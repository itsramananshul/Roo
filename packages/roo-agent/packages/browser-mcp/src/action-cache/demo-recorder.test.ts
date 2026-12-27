import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  actionFromEvent,
  appendDemoEvent,
  appendDemoStep,
  captureScript,
  DemoRecording,
  type DemoStep,
  parseDemoEvent,
} from './demo-recorder'

const PAGE = 'https://app.example/login'

function payload(over: Record<string, unknown>): string {
  return JSON.stringify({
    url: PAGE,
    role: 'textbox',
    name: 'Email',
    css: '#email',
    xpath: '/html[1]/body[1]/input[1]',
    tag: 'input',
    ...over,
  })
}

describe('capture script', () => {
  it('parses as JavaScript', () => {
    expect(() => new Function(captureScript('__rooDemo_x'))).not.toThrow()
  })

  it('names the binding it was given', () => {
    expect(captureScript('__rooDemo_abc')).toContain("window['__rooDemo_abc']")
  })
})

describe('parseDemoEvent', () => {
  it('keeps a well-formed event', () => {
    expect(
      parseDemoEvent(payload({ type: 'fill', value: 'a@b.co' })),
    ).toMatchObject({
      type: 'fill',
      value: 'a@b.co',
      css: '#email',
    })
  })

  it('never keeps a value from a sensitive field, even if the page sent one', () => {
    const event = parseDemoEvent(
      payload({
        type: 'fill',
        sensitive: true,
        value: 'hunter2',
        name: 'Password',
      }),
    )
    expect(event?.value).toBeUndefined()
    expect(event?.sensitive).toBe(true)
  })

  it('keeps typed text longer than 2000 characters whole', () => {
    const long = 'Hello there. '.repeat(300).trim()
    const event = parseDemoEvent(payload({ type: 'fill', value: long }))
    expect(event?.value).toBe(long)
    expect(event && actionFromEvent(event).value).toBe(long)
  })

  it('keeps the text of the row a click was in', () => {
    const event = parseDemoEvent(
      payload({ type: 'click', name: 'Delete', row: 'Newsletter Delete' }),
    )
    expect(event && actionFromEvent(event).locator?.row).toBe(
      'Newsletter Delete',
    )
  })

  it('drops unknown event types and malformed payloads', () => {
    expect(parseDemoEvent(payload({ type: 'scroll' }))).toBeNull()
    expect(parseDemoEvent('{not json')).toBeNull()
    expect(parseDemoEvent('x'.repeat(20_000))).toBeNull()
  })

  it('keeps the shadow or frame path of the element', () => {
    const event = parseDemoEvent(
      payload({
        type: 'click',
        role: 'button',
        name: 'Close',
        rootPath: [{ kind: 'shadow', css: '#host' }],
      }),
    )
    expect(event && actionFromEvent(event).locator?.rootPath).toEqual([
      { kind: 'shadow', css: '#host' },
    ])
  })
})

describe('demonstration steps', () => {
  it('turns events into cache actions with locator bundles', () => {
    const click = parseDemoEvent(
      payload({ type: 'click', role: 'button', name: 'Sign in', css: '#go' }),
    )
    expect(click && actionFromEvent(click)).toMatchObject({
      kind: 'click',
      locator: {
        role: 'button',
        name: 'Sign in',
        css: '#go',
        urlPattern: 'https://app.example/login',
      },
    })
    const secret = parseDemoEvent(
      payload({ type: 'fill', sensitive: true, name: 'Password', css: '#pw' }),
    )
    expect(secret && actionFromEvent(secret)).toMatchObject({
      kind: 'fill',
      value: null,
      secret: true,
    })
  })

  it('merges repeated typing into one field and keeps the final value', () => {
    const steps: DemoStep[] = []
    for (const value of ['an', 'ann@ex', 'ann@example.com']) {
      const event = parseDemoEvent(payload({ type: 'fill', value }))
      if (event) appendDemoStep(steps, actionFromEvent(event))
    }
    const enter = parseDemoEvent(payload({ type: 'press', key: 'Enter' }))
    if (enter) appendDemoStep(steps, actionFromEvent(enter))
    expect(steps.map((step) => step.label)).toEqual([
      'Type "ann@example.com" into textbox "Email"',
      'Press Enter',
    ])
  })

  it('bounds the total value text kept across a recording', () => {
    const steps: DemoStep[] = []
    for (let index = 0; index < 6; index++) {
      const value = `${index}`.repeat(90_000)
      const event = parseDemoEvent(
        payload({
          type: 'fill',
          value,
          css: `#field-${index}`,
          name: `Field ${index}`,
        }),
      )
      if (event) appendDemoStep(steps, actionFromEvent(event))
    }
    const total = steps.reduce(
      (sum, step) => sum + ((step.action.value as string) ?? '').length,
      0,
    )
    expect(steps[0].action.value).toHaveLength(90_000)
    expect(steps[4].action.value).toHaveLength(90_000)
    expect(steps[5].action.value).toHaveLength(50_000)
    expect(total).toBe(500_000)
  })

  it('keeps typing into two different fields as two steps', () => {
    const steps: DemoStep[] = []
    const a = parseDemoEvent(payload({ type: 'fill', value: 'Ann' }))
    const b = parseDemoEvent(
      payload({ type: 'fill', value: 'Lee', css: '#last', name: 'Last name' }),
    )
    if (a) appendDemoStep(steps, actionFromEvent(a))
    if (b) appendDemoStep(steps, actionFromEvent(b))
    expect(steps).toHaveLength(2)
  })

  it('keeps fills in different shadow roots as separate steps', () => {
    const steps: DemoStep[] = []
    const a = parseDemoEvent(
      payload({
        type: 'fill',
        value: 'first',
        css: 'input',
        name: 'First',
        rootPath: [{ kind: 'shadow', css: '#a' }],
      }),
    )
    const b = parseDemoEvent(
      payload({
        type: 'fill',
        value: 'second',
        css: 'input',
        name: 'Second',
        rootPath: [{ kind: 'shadow', css: '#b' }],
      }),
    )
    if (a) appendDemoStep(steps, actionFromEvent(a))
    if (b) appendDemoStep(steps, actionFromEvent(b))
    expect(steps).toHaveLength(2)
    expect(steps.map((step) => step.action.value)).toEqual(['first', 'second'])
  })
})

/** A page with just enough DOM to run the capture script on. */
function demoPage() {
  const listeners = new Map<string, (event: object) => void>()
  const steps: DemoStep[] = []
  const element = (localName: string, id: string, type: string) => {
    const el = {
      nodeType: 1,
      localName,
      id,
      type,
      value: '',
      labels: [],
      ownerDocument: undefined as unknown,
      getAttribute: (name: string) => (name === 'aria-label' ? id : null),
      closest: () => el,
    }
    el.ownerDocument = { querySelectorAll: () => [el] }
    return el
  }
  const document = {
    addEventListener: (type: string, fn: (event: object) => void) =>
      listeners.set(type, fn),
  }
  const window = {
    __rooDemo_x: (json: string) => {
      const event = parseDemoEvent(json)
      if (event) appendDemoEvent(steps, event)
    },
  }
  new Function(
    'window',
    'document',
    'location',
    'addEventListener',
    captureScript('__rooDemo_x'),
  )(window, document, { href: PAGE }, () => {})
  type Element = ReturnType<typeof element>
  const fire = (type: string, target: Element, over: object = {}) =>
    listeners.get(type)?.({
      isTrusted: true,
      target,
      composedPath: () => [target],
      ...over,
    })
  return {
    element,
    fire,
    type: (field: Element, value: string) => {
      field.value = value
      fire('input', field)
    },
    labels: () => steps.map((step) => step.label),
  }
}

describe('keys that change fields and click', () => {
  it('records Enter in a form once, without the submit it causes', () => {
    const page = demoPage()
    const field = page.element('input', 'Email', 'text')
    const button = page.element('button', 'Sign in', 'submit')
    page.type(field, 'a@b.co')
    // Chrome sends all of this for one press of Enter.
    page.fire('keydown', field, { key: 'Enter' })
    page.fire('change', field)
    page.fire('click', button, { detail: 0 })
    page.fire('keyup', field, { key: 'Enter' })
    const once = ['Type "a@b.co" into textbox "Email"', 'Press Enter']
    expect(page.labels()).toEqual(once)

    page.fire('click', button, { detail: 1 })
    expect(page.labels()).toEqual([...once, 'Click button "Sign in"'])
  })

  it('records a long pasted message whole', () => {
    const page = demoPage()
    const field = page.element('input', 'Message', 'text')
    const long = 'Hello there. '.repeat(300).trim()
    page.type(field, long)
    page.fire('keydown', field, { key: 'Tab' })
    expect(page.labels()).toEqual([
      `Type "${long}" into textbox "Message"`,
      'Press Tab',
    ])
  })

  it('records a password field left with Tab once', () => {
    const page = demoPage()
    const field = page.element('input', 'Password', 'password')
    page.type(field, 'sunflower22')
    page.fire('keydown', field, { key: 'Tab' })
    page.fire('change', field)
    expect(page.labels()).toEqual([
      'Type "[ask the user]" into textbox "Password"',
      'Press Tab',
    ])
  })

  it('records Enter or Space on a button as one click', () => {
    for (const key of ['Enter', ' ']) {
      const page = demoPage()
      const button = page.element('button', 'Send', 'submit')
      page.fire('keydown', button, { key })
      page.fire('click', button, { detail: 0 })
      page.fire('keyup', button, { key })
      expect(page.labels()).toEqual(['Click button "Send"'])
    }
  })
})

describe('a demonstrated click on a button whose label changes', () => {
  it('keeps the label the button had when it was clicked', async () => {
    let onBinding:
      | ((params: { name: string; payload: string }) => void)
      | undefined
    let binding = ''
    const session = {
      Runtime: {
        enable: async () => {},
        addBinding: async ({ name }: { name: string }) => {
          binding = name
        },
        removeBinding: async () => {},
        evaluate: async ({ expression }: { expression: string }) =>
          expression === 'location.href'
            ? { result: { value: PAGE } }
            : { result: { objectId: 'button' } },
        releaseObject: async () => ({}),
      },
      DOM: { describeNode: async () => ({ node: { backendNodeId: 7 } }) },
      Accessibility: {
        getPartialAXTree: async () => ({
          nodes: [
            {
              backendNodeId: 7,
              role: { value: 'button' },
              name: { value: 'Following' },
            },
          ],
        }),
      },
      Page: {
        addScriptToEvaluateOnNewDocument: async () => ({ identifier: 's' }),
        removeScriptToEvaluateOnNewDocument: async () => ({}),
      },
    } as unknown as ProtocolApi
    const browser = {
      pages: { getSession: async () => ({ session }) },
      pageUi: {
        onPageEvent: (
          _page: number,
          _event: string,
          callback: (params: { name: string; payload: string }) => void,
        ) => {
          onBinding = callback
          return () => {}
        },
      },
    } as unknown as BrowserSession
    const recording = await DemoRecording.start(browser, 1)
    onBinding?.({
      name: binding,
      payload: JSON.stringify({
        type: 'click',
        url: PAGE,
        role: 'button',
        name: 'Follow',
        css: '#follow',
        xpath: '/html[1]/body[1]/button[1]',
        tag: 'button',
      }),
    })
    const steps = await recording.stop()
    expect(steps.map((step) => step.label)).toContain('Click button "Follow"')
    expect(steps.map((step) => step.label)).not.toContain(
      'Click button "Following"',
    )
  })
})
