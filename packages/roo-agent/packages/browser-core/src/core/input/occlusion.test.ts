import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'
import { findCoveringElement } from './occlusion'

/** A session whose hit-test returns `hitId` and whose cover check says `cover`. */
function session(
  hitId: number,
  cover: string | null,
  scroll = { pageX: 0, pageY: 0 },
) {
  const hitTests: Array<Record<string, unknown>> = []
  const api = {
    Page: { getLayoutMetrics: async () => ({ cssLayoutViewport: scroll }) },
    DOM: {
      getNodeForLocation: async (params: Record<string, unknown>) => {
        hitTests.push(params)
        return { backendNodeId: hitId }
      },
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
        object: { objectId: `obj-${backendNodeId}` },
      }),
    },
    Runtime: {
      callFunctionOn: async () => ({ result: { value: cover } }),
    },
  }
  return { api: api as unknown as ProtocolApi, hitTests }
}

describe('findCoveringElement', () => {
  it('hit-tests like a real click, letting pointer-events: none through', async () => {
    // Roo's glow overlay fills the page with pointer-events: none. Counting it
    // as a hit refused every click while the agent worked.
    const { api, hitTests } = session(7, null)
    await findCoveringElement(api, 7, { x: 10.4, y: 20.6 })
    expect(hitTests).toEqual([
      {
        x: 10,
        y: 21,
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false,
      },
    ])
  })

  it('looks under the pointer on a scrolled page', async () => {
    // The hit test counts from the top of the document, a click from the top
    // of the window.
    const { api, hitTests } = session(7, null, { pageX: 30, pageY: 600 })
    await findCoveringElement(api, 7, { x: 10.4, y: 20.6 })
    expect(hitTests[0]).toMatchObject({ x: 40, y: 621 })
  })

  it('is clear when the hit is the target itself', async () => {
    const { api } = session(7, 'should not be asked')
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toBeNull()
  })

  it('names a different element that would take the click', async () => {
    const { api } = session(9, '<div#banner> "cookie"')
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toBe(
      '<div#banner> "cookie"',
    )
  })

  it('refuses a point that is off the visible page', async () => {
    const hitTests: unknown[] = []
    const api = {
      Page: {
        getLayoutMetrics: async () => ({
          cssLayoutViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 1000,
            clientHeight: 800,
          },
        }),
      },
      DOM: {
        getNodeForLocation: async (params: unknown) => {
          hitTests.push(params)
          return { backendNodeId: 7 }
        },
      },
    } as unknown as ProtocolApi
    const cover = await findCoveringElement(api, 7, { x: -20, y: 10 })
    expect(cover).toContain('cannot reach')
    expect(hitTests).toEqual([])
  })

  it('refuses when the hit test finds no node', async () => {
    const api = {
      DOM: {
        getNodeForLocation: async () => ({}),
      },
    } as unknown as ProtocolApi
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toContain(
      'cannot reach',
    )
  })

  it('refuses when the outer document hit crosses a frame document', async () => {
    const api = {
      DOM: {
        getNodeForLocation: async () => ({ backendNodeId: 9 }),
        resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
          object: { objectId: `obj-${backendNodeId}` },
        }),
      },
      Runtime: {
        callFunctionOn: async (params: {
          objectId: string
          arguments?: Array<{ objectId: string }>
        }) => {
          if (params.arguments?.some((arg) => 'objectId' in arg)) {
            throw new Error('Argument object from another world')
          }
          return { result: { value: '<div#cover> "A banner"' } }
        },
      },
    } as unknown as ProtocolApi
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toBe(
      '<div#cover> "A banner"',
    )
  })

  it('refuses a sibling frame that covers the target in another document', async () => {
    const api = {
      DOM: {
        getNodeForLocation: async () => ({ backendNodeId: 9 }),
        resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
          object: { objectId: `obj-${backendNodeId}` },
        }),
      },
      Runtime: {
        callFunctionOn: async (params: {
          objectId: string
          functionDeclaration: string
          arguments?: Array<{ objectId?: string; value?: unknown }>
        }) => {
          if (params.arguments?.some((arg) => arg.objectId)) {
            throw new Error('Argument object from another world')
          }
          if (params.objectId === 'obj-9' && !params.arguments) {
            return {
              result: {
                value: {
                  frame: true,
                  description: '<iframe#other>',
                  path: '1/1',
                },
              },
            }
          }
          if (params.objectId === 'obj-7') {
            return { result: { value: false } }
          }
          return { result: { value: null } }
        },
      },
    } as unknown as ProtocolApi
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toContain(
      '<iframe#other> (outside the target frame)',
    )
  })
})

/** Just enough of a DOM node for the cover check to walk. */
interface FakeNode {
  nodeType: number
  localName: string
  parentNode: FakeNode | null
  host?: FakeNode
  assignedSlot: FakeNode | null
  slots: FakeNode[]
  assigned: FakeNode[]
}

const sharedDocument = {}

function node(localName: string, parentNode: FakeNode | null, host?: FakeNode) {
  const self = {
    nodeType: host ? 11 : 1,
    localName,
    parentNode,
    host,
    assignedSlot: null,
    slots: [],
    assigned: [],
    ownerDocument: sharedDocument,
    getAttribute: () => null,
    assignedNodes: () => self.assigned,
    querySelectorAll: () => self.slots,
    getRootNode: () => {
      let top: FakeNode = self
      while (top.parentNode) top = top.parentNode
      return top
    },
  } as FakeNode & Record<string, unknown>
  return self
}

/** <my-button><span>Save</span></my-button>, drawn as <button><slot></slot></button><div></div>. */
function webComponent(mode: 'open' | 'closed') {
  const host = node('my-button', node('body', null))
  const root = node('#shadow-root', null, host)
  const button = node('button', root)
  const slot = node('slot', button)
  const overlay = node('div', root)
  const span = node('span', host)
  root.slots.push(slot)
  slot.assigned.push(span)
  if (mode === 'open') span.assignedSlot = slot
  return { button, span, overlay }
}

/** What the shipped page function says about a click meant for `target`. */
async function coverOf(
  target: FakeNode,
  hit: FakeNode,
  action?: 'click' | 'hover',
) {
  const byId: Record<string, FakeNode> = { 'obj-7': target, 'obj-9': hit }
  const { api } = session(9, null)
  Object.assign(api.Runtime, {
    callFunctionOn: async (params: {
      objectId: string
      functionDeclaration: string
      arguments: Array<{ objectId?: string; value?: unknown }>
    }) => {
      const run = new Function(`return (${params.functionDeclaration})`)()
      const args = params.arguments.map((arg) =>
        arg.objectId ? byId[arg.objectId] : arg.value,
      )
      return { result: { value: run.apply(byId[params.objectId], args) } }
    },
  })
  return findCoveringElement(api, 7, { x: 1, y: 1 }, action)
}

describe('a hit in another document', () => {
  function framed() {
    const outerDoc: Record<string, unknown> = {}
    const innerDoc: Record<string, unknown> = {}
    outerDoc.defaultView = { frameElement: null }
    innerDoc.defaultView = { frameElement: null }
    const outerBody = node('body', null)
    outerBody.ownerDocument = outerDoc as never
    const iframe = node('iframe', outerBody)
    iframe.ownerDocument = outerDoc as never
    const cover = node('div', outerBody)
    cover.ownerDocument = outerDoc as never
    ;(outerDoc.defaultView as { frameElement: unknown }).frameElement = null
    ;(innerDoc.defaultView as { frameElement: unknown }).frameElement = iframe
    const innerBody = node('body', null)
    innerBody.ownerDocument = innerDoc as never
    const target = node('button', innerBody)
    target.ownerDocument = innerDoc as never
    return { target, iframe, cover }
  }

  it('lets a click go into the frame element that holds the target', async () => {
    const { target, iframe } = framed()
    expect(await coverOf(target, iframe)).toBeNull()
  })

  it('says an overlay from the outer page covers the frame target', async () => {
    const { target, cover } = framed()
    expect(await coverOf(target, cover)).toContain('outside the target frame')
  })
})

describe('what an ancestor hit means', () => {
  it('does not accept an ancestor that is not a label or shadow host', async () => {
    const body = node('body', null)
    const wrapper = node('div', body)
    const button = node('button', wrapper)
    expect(await coverOf(button, wrapper)).toContain('cannot reach')
  })

  it('accepts a hit inside the control label', async () => {
    const body = node('body', null)
    const label = node('label', body)
    const span = node('span', label)
    const input = node('input', label) as FakeNode & { labels?: FakeNode[] }
    input.labels = [label]
    expect(await coverOf(input, span)).toBeNull()
  })
})

describe('a code editor whose drawn text lies over its hidden input', () => {
  it('does not count the editor lines as covering its input', async () => {
    const { document } = parseHTML(
      '<body><div class="monaco-editor"><div class="monaco-scrollable-element"><div class="view-lines">Plan</div></div><textarea class="inputarea"></textarea></div></body>',
    )
    const target = document.querySelector('textarea')
    const hit = document.querySelector('.view-lines')
    expect(
      await coverOf(target as unknown as FakeNode, hit as unknown as FakeNode),
    ).toBeNull()
  })

  it('still sees a control inside the editor over its input', async () => {
    const { document } = parseHTML(
      '<body><div class="monaco-editor"><div class="monaco-scrollable-element"><button class="action">Run</button></div><textarea class="inputarea"></textarea></div></body>',
    )
    const target = document.querySelector('textarea')
    const hit = document.querySelector('button')
    expect(
      await coverOf(target as unknown as FakeNode, hit as unknown as FakeNode),
    ).toContain('<button')
  })

  it('still sees an option covering a field inside a role=textbox wrapper', async () => {
    const { document } = parseHTML(
      '<body><div role="textbox"><input class="combo"><ul><li class="option">Option</li></ul></div></body>',
    )
    const target = document.querySelector('.combo')
    const hit = document.querySelector('.option')
    expect(
      await coverOf(target as unknown as FakeNode, hit as unknown as FakeNode),
    ).toContain('<li')
  })
})

describe('a label placed in the slot of a web component', () => {
  for (const mode of ['open', 'closed'] as const) {
    it(`does not cover the button it is drawn in (${mode} shadow root)`, async () => {
      const { button, span } = webComponent(mode)
      expect(await coverOf(button, span)).toBeNull()
    })

    it(`still sees what lies over that button (${mode} shadow root)`, async () => {
      const { button, overlay } = webComponent(mode)
      expect(await coverOf(button, overlay)).toStartWith('<div>')
    })
  }
})

describe('hovering a covered element', () => {
  it('reaches a disabled button through the tooltip wrapper around it', async () => {
    const body = node('body', null)
    const wrapper = node('span', body)
    const button = node('button', wrapper)
    expect(await coverOf(button, wrapper, 'hover')).toBeNull()
    expect(await coverOf(button, wrapper)).toContain('ancestor of the target')
    // Something beside it still covers it.
    expect(await coverOf(button, node('div', body), 'hover')).toBe('<div>')
  })

  it('refuses and names what lies on top instead of hovering it', async () => {
    const moves: unknown[] = []
    const session = {
      DOM: {
        scrollIntoViewIfNeeded: async () => ({}),
        getContentQuads: async () => ({
          quads: [[0, 0, 100, 0, 100, 100, 0, 100]],
        }),
        getNodeForLocation: async () => ({ backendNodeId: 9 }),
        resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
          object: { objectId: `obj-${backendNodeId}` },
        }),
      },
      Page: {
        getLayoutMetrics: async () => ({
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
        }),
      },
      Runtime: {
        callFunctionOn: async () => ({
          result: { value: '<div#modal> "Modal" (topmost: <span>)' },
        }),
      },
      Input: {
        dispatchMouseEvent: async (event: unknown) => {
          moves.push(event)
        },
      },
    } as unknown as ProtocolApi
    const observer = {
      lastRefs: new Map(),
      resolveRef: async () => ({ session, backendNodeId: 7 }),
    } as unknown as Observer
    const pages = {
      getSession: async () => ({ session }),
    } as unknown as PageManager
    const input = new Input(observer, pages, 1)
    await expect(input.hover('e1')).rejects.toThrow('<div#modal>')
    expect(moves).toEqual([])
  })
})
