import { describe, expect, it } from 'bun:test'
import {
  actionFromEvent,
  appendDemoStep,
  captureScript,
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
})
