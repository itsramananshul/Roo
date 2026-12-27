import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { parseHTML } from 'linkedom'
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

function node(localName: string, parentNode: FakeNode | null, host?: FakeNode) {
  const self = {
    nodeType: host ? 11 : 1,
    localName,
    parentNode,
    host,
    assignedSlot: null,
    slots: [],
    assigned: [],
    ownerDocument: {},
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
async function coverOf(target: FakeNode, hit: FakeNode) {
  const byId: Record<string, FakeNode> = { 'obj-7': target, 'obj-9': hit }
  const { api } = session(9, null)
  Object.assign(api.Runtime, {
    callFunctionOn: async (params: {
      objectId: string
      functionDeclaration: string
      arguments: Array<{ objectId: string }>
    }) => {
      const run = new Function(`return (${params.functionDeclaration})`)()
      const args = params.arguments.map((arg) => byId[arg.objectId])
      return { result: { value: run.apply(byId[params.objectId], args) } }
    },
  })
  return findCoveringElement(api, 7, { x: 1, y: 1 })
}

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
