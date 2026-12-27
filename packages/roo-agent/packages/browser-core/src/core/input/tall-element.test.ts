import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

/** An editor 10000 px high in a window of 1000x800. Clicks outside reach nothing. */
function tallEditor() {
  const state = { focused: false, text: '', hoverY: -1 }
  const session = {
    DOM: {
      scrollIntoViewIfNeeded: async () => ({}),
      getContentQuads: async () => ({
        quads: [[0, 100, 700, 100, 700, 10100, 0, 10100]],
      }),
      resolveNode: async () => ({ object: { objectId: 'editor' } }),
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 },
      }),
    },
    Runtime: {
      evaluate: async () => ({ result: {} }),
      callFunctionOn: async () => ({ result: {} }),
    },
    Input: {
      dispatchMouseEvent: async (e: { type: string; x: number; y: number }) => {
        if (e.type === 'mouseMoved') state.hoverY = e.y
        if (e.type === 'mousePressed') {
          state.focused = e.x < 700 && e.y >= 100 && e.y < 800
        }
      },
      dispatchKeyEvent: async (e: { type: string; text?: string }) => {
        if (state.focused && e.type !== 'keyUp') state.text += e.text ?? ''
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
  return { state, input: new Input(observer, pages, 1) }
}

describe('an editor taller than the window', () => {
  it('takes the text typed after a click', async () => {
    const { state, input } = tallEditor()
    await input.click('e1')
    await input.type('abc')
    expect(state.text).toBe('abc')
  })

  it('hovers the part of the element inside the window', async () => {
    const { state, input } = tallEditor()
    await input.hover('e1')
    expect(state.hoverY).toBeGreaterThanOrEqual(100)
    expect(state.hoverY).toBeLessThan(800)
  })

  it('takes the text of a fill with clear:false', async () => {
    const { state, input } = tallEditor()
    await input.fill('e1', 'abc', { clear: false })
    expect(state.text).toBe('abc')
  })
})
