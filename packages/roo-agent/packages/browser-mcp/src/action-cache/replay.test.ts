import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import {
  type CachedAction,
  cacheKey,
  describeAction,
  scopeVersion,
} from './cached-action'
import { createCdpReplayDriver } from './cdp-driver'
import {
  captureLocator,
  LOCATOR_FN,
  type LocatorBundle,
  matchesIdentity,
  refIdentity,
  urlMatches,
  urlPatternOf,
} from './locator'
import { type LocateStrategy, type ReplayDriver, replayActions } from './replay'

/**
 * A fake page for replay: a list of elements, each findable by CSS, XPath or
 * text and carrying an accessibility role/name, plus a log of what was done.
 */
interface FakeElement {
  id: number
  css: string
  xpath: string
  text: string
  role: string
  name: string
}

function fakePage(url: string, elements: FakeElement[]) {
  const performed: string[] = []
  const page = { url, elements }
  const driver: ReplayDriver = {
    currentUrl: async () => page.url,
    candidates: async (bundle: LocatorBundle, strategy: LocateStrategy) =>
      page.elements
        .filter((el) =>
          strategy === 'css'
            ? el.css === bundle.css
            : strategy === 'xpath'
              ? el.xpath === bundle.xpath
              : el.text === bundle.text,
        )
        .map((el) => el.id),
    identity: async (id) => {
      const el = page.elements.find((each) => each.id === id)
      return el && { role: el.role, name: el.name }
    },
    perform: async (action: CachedAction, id?: number) => {
      performed.push(`${action.kind}:${id ?? action.url ?? action.key}`)
      if (action.kind === 'navigate' && action.url) page.url = action.url
    },
    row: async () => ({ same: false }),
    rowTargets: async () => [],
    capture: async (id, identity) => {
      const el = page.elements.find((each) => each.id === id) as FakeElement
      return {
        ...identity,
        css: el.css,
        xpath: el.xpath,
        text: el.text,
        urlPattern: urlPatternOf(page.url),
      }
    },
    settle: async () => {},
    pause: async () => {},
  }
  return { driver, performed, page }
}

const ORDERS = 'https://shop.example/orders/123'
const pattern = urlPatternOf(ORDERS)

function bundle(over: Partial<LocatorBundle>): LocatorBundle {
  return {
    role: 'button',
    name: 'Save',
    css: '#save',
    xpath: '/html[1]/body[1]/button[1]',
    text: 'Save',
    urlPattern: pattern,
    ...over,
  }
}

describe('cache key', () => {
  const click: CachedAction = { kind: 'click', locator: bundle({}) }

  it('is stable for the same scope, step, action and page shape', () => {
    expect(cacheKey('playbook:a', 0, click)).toBe(
      cacheKey('playbook:a', 0, { ...click }),
    )
  })

  it('changes with the scope, the step, the target and the page shape', () => {
    const base = cacheKey('playbook:a', 0, click)
    expect(cacheKey('playbook:b', 0, click)).not.toBe(base)
    expect(cacheKey('playbook:a', 1, click)).not.toBe(base)
    expect(
      cacheKey('playbook:a', 0, {
        ...click,
        locator: bundle({ name: 'Delete' }),
      }),
    ).not.toBe(base)
    expect(
      cacheKey('playbook:a', 0, {
        ...click,
        locator: bundle({ urlPattern: 'https://shop.example/cart' }),
      }),
    ).not.toBe(base)
  })

  it('leaves out typed values and selectors, so refreshing them keeps the entry', () => {
    const fill: CachedAction = {
      kind: 'fill',
      locator: bundle({ role: 'textbox', name: 'Email' }),
      value: 'a@example.com',
    }
    expect(cacheKey('s', 2, fill)).toBe(
      cacheKey('s', 2, {
        ...fill,
        value: 'b@example.com',
        locator: { ...(fill.locator as LocatorBundle), css: '#email-2' },
      }),
    )
  })

  it('invalidates through the scope version when the playbook text changes', () => {
    expect(scopeVersion('1. Open\n2. Save')).toBe(
      scopeVersion('1. Open   2. Save'),
    )
    expect(scopeVersion('1. Open\n2. Save')).not.toBe(
      scopeVersion('1. Open\n2. Delete'),
    )
  })
})

describe('locator helpers', () => {
  it('records no name for a ref named after its text, so a replay still matches', () => {
    const recorded = refIdentity({
      role: 'generic',
      name: 'Archive',
      nameFromText: true,
    })
    expect(matchesIdentity(recorded, { role: 'generic', name: '' })).toBe(true)
    expect(refIdentity({ role: 'button', name: 'Save' }).name).toBe('Save')
  })

  it('turns ids in a URL into wildcards and matches other records', () => {
    expect(urlPatternOf('https://x.test/orders/8812/edit?tab=1#a')).toBe(
      'https://x.test/orders/*/edit',
    )
    expect(
      urlMatches(
        'https://x.test/orders/*/edit',
        'https://x.test/orders/9/edit',
      ),
    ).toBe(true)
    expect(
      urlMatches('https://x.test/orders/*/edit', 'https://x.test/cart'),
    ).toBe(false)
    expect(urlMatches('', 'https://anything.test/')).toBe(true)
  })

  it('does not take an existing record for the page of a new one', () => {
    const recorded = urlPatternOf('https://x.test/orders/new')
    expect(urlMatches(recorded, 'https://x.test/orders/8812')).toBe(false)
    expect(urlMatches(recorded, 'https://x.test/orders/new?from=1')).toBe(true)
  })

  it('validates role and name, ignoring case and whitespace', () => {
    expect(
      matchesIdentity(
        { role: 'button', name: 'Save  draft' },
        { role: 'button', name: 'save draft' },
      ),
    ).toBe(true)
    expect(
      matchesIdentity(
        { role: 'button', name: 'Save' },
        { role: 'link', name: 'Save' },
      ),
    ).toBe(false)
    expect(
      matchesIdentity(
        { role: 'button', name: 'Save' },
        { role: 'button', name: 'Delete' },
      ),
    ).toBe(false)
  })

  it('compares a long name after cutting it to the recorded length', () => {
    const full = 'A very long card title '.repeat(15)
    const recorded = { role: 'link', name: full.slice(0, 200) }
    expect(matchesIdentity(recorded, { role: 'link', name: full })).toBe(true)
    expect(
      matchesIdentity(recorded, {
        role: 'link',
        name: `Other ${full}`,
      }),
    ).toBe(false)
  })

  it('ships an in-page locator function that parses', () => {
    expect(() => new Function(`return (${LOCATOR_FN})`)()).not.toThrow()
  })

  it('describes actions the way a person reads them, never showing secrets', () => {
    expect(describeAction({ kind: 'click', locator: bundle({}) })).toBe(
      'Click button "Save"',
    )
    expect(
      describeAction({
        kind: 'fill',
        locator: bundle({ role: 'textbox', name: 'Password' }),
        value: null,
        secret: true,
      }),
    ).toBe('Type "[ask the user]" into textbox "Password"')
  })
})

/** A fake page for capture and candidate lookup over a linkedom document. */
function locatorPage(
  document: Document,
  target: Element,
  backendNodeId: number,
) {
  const CSS = { escape: (text: string) => text }
  const win = { CSS }
  const objects = new Map<string, Element>()
  const objectIds = new Map<Element, string>()
  const backends = new Map<Element, number>()
  const arrays = new Map<string, Element[]>()
  let next = 0
  const register = (el: Element, backend?: number) => {
    let id = objectIds.get(el)
    if (!id) {
      id = `obj-${++next}`
      objectIds.set(el, id)
      objects.set(id, el)
    }
    if (backend !== undefined) backends.set(el, backend)
    return id
  }
  register(target, backendNodeId)
  return {
    Runtime: {
      callFunctionOn: async (a: {
        functionDeclaration: string
        objectId: string
        arguments?: { value: unknown }[]
      }) => {
        const el = objects.get(a.objectId)
        const fn = new Function(
          'window',
          'document',
          'CSS',
          `return (${a.functionDeclaration})`,
        )(win, document, CSS) as (...args: unknown[]) => unknown
        return {
          result: {
            value: fn.apply(
              el,
              (a.arguments ?? []).map((arg) => arg.value),
            ),
          },
        }
      },
      evaluate: async ({ expression }: { expression: string }) => {
        const value = new Function(
          'window',
          'document',
          'CSS',
          `return ${expression}`,
        )(win, document, CSS) as Element[]
        const id = `array-${next++}`
        arrays.set(id, Array.from(value))
        return { result: { objectId: id } }
      },
      getProperties: async ({ objectId }: { objectId: string }) => ({
        result: (arrays.get(objectId) ?? []).map((el, index) => ({
          name: String(index),
          value: { objectId: register(el) },
        })),
      }),
      releaseObject: async () => ({}),
      releaseObjectGroup: async () => ({}),
    },
    DOM: {
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => {
        const el = [...backends].find(([, id]) => id === backendNodeId)?.[0]
        return {
          object: {
            objectId: el ? register(el, backendNodeId) : undefined,
          },
        }
      },
      describeNode: async ({ objectId }: { objectId: string }) => {
        const el = objects.get(objectId) as Element
        if (!backends.has(el)) backends.set(el, 100 + backends.size)
        return { node: { backendNodeId: backends.get(el) } }
      },
    },
  } as unknown as ProtocolApi
}

function sessionOf(session: ProtocolApi): BrowserSession {
  return {
    pages: { getSession: async () => ({ session }) },
  } as unknown as BrowserSession
}

describe('steps inside a shadow root or an embedded frame', () => {
  it('records and finds a button in a shadow root, not the page button', async () => {
    const { document } = parseHTML(
      '<body><button>Close</button><div id="host"></div></body>',
    )
    const host = document.getElementById('host') as unknown as HTMLElement
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<section><button>Close</button></section>'
    const target = shadow.querySelector('button') as unknown as Element
    const session = locatorPage(document as unknown as Document, target, 7)
    const found = await captureLocator(session, 7, 'https://app.example/', {
      role: 'button',
      name: 'Close',
    })
    expect(found.rootPath).toEqual([{ kind: 'shadow', css: '#host' }])
    const driver = createCdpReplayDriver(sessionOf(session), 1)
    expect(await driver.candidates(found, 'css')).toEqual([7])
  })

  it('records and finds a button in an embedded frame, not the page button', async () => {
    const { document } = parseHTML(
      '<body><iframe id="frame"></iframe><button>Close</button></body>',
    )
    const { document: child } = parseHTML('<body><button>Close</button></body>')
    const frame = document.getElementById('frame') as unknown as HTMLElement
    const childDoc = child as unknown as Document
    Object.defineProperty(frame, 'contentDocument', { value: childDoc })
    Object.defineProperty(child, 'defaultView', {
      value: { frameElement: frame, top: null },
      configurable: true,
    })
    const target = child.querySelector('button') as unknown as Element
    const session = locatorPage(document as unknown as Document, target, 7)
    const found = await captureLocator(session, 7, 'https://app.example/', {
      role: 'button',
      name: 'Close',
    })
    expect(found.rootPath).toEqual([{ kind: 'frame', css: '#frame' }])
    const driver = createCdpReplayDriver(sessionOf(session), 1)
    expect(await driver.candidates(found, 'css')).toEqual([7])
  })
})

describe('replayActions', () => {
  const save: FakeElement = {
    id: 1,
    css: '#save',
    xpath: '/html[1]/body[1]/button[1]',
    text: 'Save',
    role: 'button',
    name: 'Save',
  }

  it('replays every step from the cache without healing (all hits)', async () => {
    const { driver, performed } = fakePage('about:blank', [save])
    const outcome = await replayActions(
      [
        { kind: 'navigate', url: ORDERS },
        { kind: 'click', locator: bundle({}) },
        { kind: 'press', key: 'Enter' },
      ],
      driver,
    )
    expect(outcome.completed).toBe(true)
    expect(outcome.steps.map((s) => s.status)).toEqual(['hit', 'hit', 'hit'])
    expect(performed).toEqual([`navigate:${ORDERS}`, 'click:1', 'press:Enter'])
  })

  it('falls back to XPath when the selector drifted, and rewrites the entry', async () => {
    const moved = { ...save, css: '#save-v2' }
    const { driver, performed } = fakePage(ORDERS, [moved])
    const updates: Array<{ index: number; css?: string; status: string }> = []
    const outcome = await replayActions(
      [{ kind: 'click', locator: bundle({}) }],
      driver,
      {
        onUpdate: async (index, action, status) => {
          updates.push({ index, css: action.locator?.css, status })
        },
      },
    )
    expect(outcome.completed).toBe(true)
    expect(outcome.steps[0]).toMatchObject({ status: 'hit', via: 'xpath' })
    expect(performed).toEqual(['click:1'])
    expect(updates).toEqual([{ index: 0, css: '#save-v2', status: 'hit' }])
  })

  it('refreshes the selectors before acting, so a click that removes the element still heals the entry', async () => {
    const moved = { ...save, css: '#save-v2' }
    const { driver, page } = fakePage(ORDERS, [moved])
    const perform = driver.perform
    driver.perform = async (action, id) => {
      await perform(action, id)
      page.elements = []
    }
    const updates: string[] = []
    const outcome = await replayActions(
      [{ kind: 'click', locator: bundle({}) }],
      driver,
      {
        onUpdate: async (_index, action) => {
          updates.push(action.locator?.css ?? '')
        },
      },
    )
    expect(outcome.completed).toBe(true)
    expect(updates).toEqual(['#save-v2'])
  })

  it('rejects a candidate whose role/name changed, even if the selector matches', async () => {
    const swapped = { ...save, name: 'Delete' }
    const { driver, performed } = fakePage(ORDERS, [swapped])
    const outcome = await replayActions(
      [{ kind: 'click', locator: bundle({}) }],
      driver,
      {
        locateAttempts: 1,
      },
    )
    expect(outcome.completed).toBe(false)
    expect(outcome.stoppedAt?.reason).toBe('needs_model')
    expect(performed).toEqual([])
  })

  /** The recorded place holds an unnamed `role` element with this text now. */
  async function replayUnnamed(
    recorded: Partial<LocatorBundle>,
    live: { role: string; innerText: string; isContentEditable?: boolean },
  ) {
    const { driver, performed } = fakePage(ORDERS, [
      { ...save, role: live.role, name: '', text: live.innerText },
    ])
    const session = {
      Accessibility: {
        getPartialAXTree: async () => ({
          nodes: [{ backendDOMNodeId: 1, role: { value: live.role } }],
        }),
      },
      DOM: { resolveNode: async () => ({ object: { objectId: 'o' } }) },
      Runtime: {
        callFunctionOn: async (call: {
          functionDeclaration: string
          arguments: { value: unknown }[]
        }) => ({
          result: {
            value: new Function(`return (${call.functionDeclaration})`)().call(
              { localName: 'div', ...live },
              ...call.arguments.map((each) => each.value),
            ),
          },
        }),
        releaseObject: async () => {},
      },
    }
    driver.identity = createCdpReplayDriver(
      {
        pages: { getSession: async () => ({ session }) },
      } as unknown as BrowserSession,
      1,
    ).identity
    await replayActions(
      [{ kind: 'click', locator: bundle({ name: '', ...recorded }) }],
      driver,
      { locateAttempts: 1 },
    )
    return performed
  }

  it('clicks an unnamed box only while it says the recorded text', async () => {
    const recorded = { role: 'generic', text: 'Archive' }
    expect(
      await replayUnnamed(recorded, {
        role: 'generic',
        innerText: 'Delete account',
      }),
    ).toEqual([])
    expect(
      await replayUnnamed(recorded, {
        role: 'generic',
        innerText: ' Archive\n',
      }),
    ).toEqual(['click:1'])
  })

  it('does not compare the text of a field, which is its value', async () => {
    expect(
      await replayUnnamed(
        { role: 'generic', text: 'old note' },
        { role: 'generic', innerText: 'new note', isContentEditable: true },
      ),
    ).toEqual(['click:1'])
    expect(
      await replayUnnamed(
        { role: 'combobox', text: 'Red' },
        { role: 'combobox', innerText: 'Blue' },
      ),
    ).toEqual(['click:1'])
  })

  it('heals a missing target once through the model and updates the cache', async () => {
    const renamed: FakeElement = {
      id: 7,
      css: '#store',
      xpath: '/html[1]/body[1]/div[1]/button[1]',
      text: 'Store',
      role: 'button',
      name: 'Store',
    }
    const { driver, performed } = fakePage(ORDERS, [renamed])
    let healCalls = 0
    const updates: string[] = []
    const outcome = await replayActions(
      [{ kind: 'click', locator: bundle({}) }],
      driver,
      {
        locateAttempts: 1,
        heal: async () => {
          healCalls++
          return {
            backendNodeId: 7,
            locator: bundle({ name: 'Store', css: '#store', text: 'Store' }),
          }
        },
        onUpdate: async (index, action, status) => {
          updates.push(`${index}:${status}:${action.locator?.name}`)
        },
      },
    )
    expect(healCalls).toBe(1)
    expect(outcome.completed).toBe(true)
    expect(outcome.steps[0]?.status).toBe('healed')
    expect(performed).toEqual(['click:7'])
    expect(updates).toEqual(['0:healed:Store'])
  })

  it('stops for the model when the page is not the recorded one', async () => {
    const { driver } = fakePage('https://shop.example/cart', [save])
    const outcome = await replayActions(
      [{ kind: 'click', locator: bundle({}) }],
      driver,
      {
        locateAttempts: 1,
      },
    )
    expect(outcome.stoppedAt?.reason).toBe('needs_model')
    expect(outcome.stoppedAt?.detail).toContain('recorded on')
  })

  it('never replays a secret: it stops and hands the step back', async () => {
    const field = {
      ...save,
      id: 3,
      role: 'textbox',
      name: 'Password',
      css: '#pw',
    }
    const { driver, performed } = fakePage(ORDERS, [save, field])
    const outcome = await replayActions(
      [
        { kind: 'click', locator: bundle({}) },
        {
          kind: 'fill',
          locator: bundle({ role: 'textbox', name: 'Password', css: '#pw' }),
          value: null,
          secret: true,
        },
      ],
      driver,
    )
    expect(outcome.steps.map((s) => s.status)).toEqual(['hit'])
    expect(outcome.stoppedAt).toMatchObject({ index: 1, reason: 'needs_value' })
    expect(performed).toEqual(['click:1'])
  })

  it('resumes from a later step', async () => {
    const { driver, performed } = fakePage(ORDERS, [save])
    const outcome = await replayActions(
      [
        { kind: 'press', key: 'Tab' },
        { kind: 'click', locator: bundle({}) },
      ],
      driver,
      { startAt: 1 },
    )
    expect(outcome.completed).toBe(true)
    expect(outcome.steps.map((s) => s.index)).toEqual([1])
    expect(performed).toEqual(['click:1'])
  })
})
