import { describe, expect, test } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { PageManager } from '../pages'
import type { FrameRegistry } from './frames'
import { Observer } from './observer'

const DOCUMENT = 1

/** What the browser tells about a page with one Delete button. */
interface Page {
  markup: string
  button: number
  /** Nodes the page took out that the browser has not cleaned up yet. */
  detached: number[]
  /** Another one after the page moved on, with node ids counted anew. */
  loader?: string
  /** Runs while the browser looks up a node. */
  onResolve?: () => void
}

function observe(page: Page): Observer {
  const session = {
    Page: {
      getFrameTree: async () => ({
        frameTree: {
          frame: {
            id: 'main',
            loaderId: page.loader ?? 'loader',
            url: 'https://a.test/',
          },
        },
      }),
    },
    DOM: {
      getOuterHTML: async () => ({ outerHTML: page.markup }),
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => {
        if (![DOCUMENT, page.button, ...page.detached].includes(backendNodeId))
          throw new Error('No node with given id')
        page.onResolve?.()
        return { object: { objectId: String(backendNodeId) } }
      },
    },
    Accessibility: {
      getRootAXNode: async () => ({ node: { backendDOMNodeId: DOCUMENT } }),
      getFullAXTree: async () => ({
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
          {
            nodeId: '2',
            role: { value: 'button' },
            name: { value: 'Delete' },
            backendDOMNodeId: page.button,
          },
        ],
      }),
    },
    Runtime: {
      evaluate: async () => ({ result: { value: [] } }),
      callFunctionOn: async (params: {
        objectId: string
        functionDeclaration: string
      }) => ({
        result: {
          value: params.functionDeclaration.includes('isConnected')
            ? !page.detached.includes(Number(params.objectId))
            : '',
        },
      }),
      releaseObject: async () => {},
    },
  } as unknown as ProtocolApi
  return new Observer(
    { getSession: async () => ({ session }) } as unknown as PageManager,
    {
      resolveFrameTarget: () => ({ session, axParams: {} }),
    } as unknown as FrameRegistry,
    0,
  )
}

/**
 * Pages that delete the chosen file and draw themselves again with another one
 * chosen. Neither the markup nor the accessibility tree tells which one it is.
 */
const PAGES: Record<string, string> = {
  'a hidden radio button':
    '<style>input{display:none}</style><input type="radio" name="f"><span>monday.zip</span><input type="radio" name="f"><span>tuesday.zip</span>',
  'a colour from an animation': '<p>monday.zip</p><p>tuesday.zip</p>',
  'how far a box is scrolled':
    '<div style="overflow-x:auto"><p>monday.zip</p><p>tuesday.zip</p></div>',
}

describe('a ref after the page changed', () => {
  test('still works when its element stayed', async () => {
    const page: Page = { markup: '<p>0</p>', button: 10, detached: [] }
    const observer = observe(page)
    await observer.snapshot()
    page.markup = '<p>5 new messages</p>'
    expect((await observer.resolveRef('e1')).backendNodeId).toBe(10)
  })

  for (const [choice, markup] of Object.entries(PAGES)) {
    for (const detached of [[], [10]]) {
      const where = detached.length ? 'still in memory' : 'gone'
      test(`is refused after a redraw when the choice is ${choice}, old button ${where}`, async () => {
        const page: Page = { markup, button: 10, detached: [] }
        const observer = observe(page)
        await observer.snapshot()
        Object.assign(page, { button: 20, detached })
        await expect(observer.resolveRef('e1')).rejects.toThrow(/Stale ref/)

        await observer.snapshot()
        expect((await observer.resolveRef('e2')).backendNodeId).toBe(20)
      })
    }
  }

  test('is refused when another site has an element with the same number', async () => {
    const page: Page = { markup: '', button: 10, detached: [] }
    const observer = observe(page)
    await observer.snapshot()
    page.loader = 'other-site'
    await expect(observer.resolveRef('e1')).rejects.toThrow(/Stale ref/)

    await observer.snapshot()
    expect((await observer.resolveRef('e1')).backendNodeId).toBe(10)
  })

  test('is refused when the page moves on while the ref is looked up', async () => {
    const page: Page = { markup: '', button: 10, detached: [] }
    const observer = observe(page)
    await observer.snapshot()
    page.onResolve = () => {
      page.loader = 'other-site'
    }
    await expect(observer.resolveRef('e1')).rejects.toThrow(/Stale ref/)
  })
})
