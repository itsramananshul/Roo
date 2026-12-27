import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { getElementCenter, pointOnScreen } from './geometry'
import { Input } from './input'

function page(options: { option?: boolean } = {}) {
  const dispatched: Array<{ type: string; x?: number; y?: number }> = []
  let jsClicked = 0
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({ quads: [] }),
      getBoxModel: async () => ({ model: {} }),
      resolveNode: async () => ({ object: { objectId: 'el' } }),
      focus: async () => ({}),
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
      }),
    },
    Runtime: {
      evaluate: async () => ({ result: {} }),
      releaseObject: async () => ({}),
      callFunctionOn: async (params: {
        functionDeclaration: string
        objectId?: string
        returnByValue?: boolean
      }) => {
        if (params.functionDeclaration.includes('getBoundingClientRect')) {
          return {
            result: { value: { x: 0, y: 0, w: 0, h: 0 } },
          }
        }
        if (params.functionDeclaration.includes("localName==='option'")) {
          return { result: { value: options.option === true } }
        }
        if (params.functionDeclaration.includes('this.click()')) {
          jsClicked++
          return { result: {} }
        }
        return { result: {} }
      },
    },
    Input: {
      dispatchMouseEvent: async (event: {
        type: string
        x?: number
        y?: number
      }) => {
        dispatched.push(event)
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
  return {
    session,
    input: new Input(observer, pages, 1),
    dispatched,
    jsClicked: () => jsClicked,
  }
}

describe('an element without a visible box', () => {
  it('does not use the top left corner as its centre', async () => {
    const { session } = page()
    await expect(getElementCenter(session, 7)).rejects.toThrow()
  })

  it('does not click the top left corner of the page', async () => {
    const { input, dispatched, jsClicked } = page()
    await input.click('e1')
    expect(dispatched.some((event) => event.type === 'mousePressed')).toBe(
      false,
    )
    expect(jsClicked()).toBe(1)
  })

  it('scrolls an element hidden by a scroll container instead of using its unclipped box', async () => {
    let scrolled = 0
    const session = {
      DOM: {
        scrollIntoViewIfNeeded: async () => {
          scrolled += 1
          return {}
        },
        getContentQuads: async () => ({
          quads: [[0, 0, 100, 0, 100, 100, 0, 100]],
        }),
        resolveNode: async () => ({ object: { objectId: 'el' } }),
      },
      Page: {
        getLayoutMetrics: async () => ({
          cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
        }),
      },
      Runtime: {
        callFunctionOn: async (params: { functionDeclaration: string }) => {
          if (params.functionDeclaration.includes('overflowX'))
            return { result: { value: null } }
          return { result: { value: { x: 0, y: 0, w: 100, h: 100 } } }
        },
      },
    } as unknown as ProtocolApi
    expect(await pointOnScreen(session, 7)).toEqual({ x: 50, y: 50 })
    expect(scrolled).toBe(1)
  })

  it('points a dropdown option to kind=select', async () => {
    const { input, dispatched, jsClicked } = page({ option: true })
    await expect(input.click('e1')).rejects.toThrow('kind=select')
    expect(dispatched).toEqual([])
    expect(jsClicked()).toBe(0)
  })
})
