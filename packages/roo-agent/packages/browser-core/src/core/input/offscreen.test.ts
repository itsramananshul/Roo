import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { Observer } from '../observer/observer'
import type { PageManager } from '../pages'
import { Input } from './input'

const VIEW = { width: 1000, height: 800 }

/**
 * A long page in an 800 px window. Elements are given by their top and height
 * on the page; the log names the element each press, release and wheel reached,
 * or "outside" for a point that is not in the window.
 */
function fakePage(elements: Record<number, { top: number; height: number }>) {
  let scrollY = 0
  const log: string[] = []
  const moves: string[] = []
  const at = (y: number) => {
    if (y < 0 || y >= VIEW.height) return 'outside'
    const hit = Object.entries(elements).find(
      ([, e]) => y + scrollY >= e.top && y + scrollY < e.top + e.height,
    )
    return hit ? `node ${hit[0]}` : 'page'
  }
  const session = {
    Page: {
      getLayoutMetrics: async () => ({
        layoutViewport: { clientWidth: VIEW.width, clientHeight: VIEW.height },
        cssLayoutViewport: {
          clientWidth: VIEW.width,
          clientHeight: VIEW.height,
        },
      }),
    },
    DOM: {
      scrollIntoViewIfNeeded: async (p: { backendNodeId: number }) => {
        const e = elements[p.backendNodeId]
        const seen =
          e.top >= scrollY && e.top + e.height <= scrollY + VIEW.height
        if (!seen) scrollY = Math.max(0, e.top + e.height / 2 - VIEW.height / 2)
      },
      getContentQuads: async (p: { backendNodeId: number }) => {
        const e = elements[p.backendNodeId]
        const top = e.top - scrollY
        const bottom = top + e.height
        return { quads: [[0, top, 200, top, 200, bottom, 0, bottom]] }
      },
    },
    Input: {
      dispatchMouseEvent: async (e: { type: string; y: number }) => {
        if (e.type === 'mouseMoved') moves.push(at(e.y))
        else log.push(`${e.type} ${at(e.y)}`)
      },
    },
  } as unknown as ProtocolApi
  const observer = {
    resolveRef: async (ref: string) => ({
      session,
      backendNodeId: Number(ref.slice(1)),
    }),
  } as unknown as Observer
  const pages = {
    getSession: async () => ({ session }),
  } as unknown as PageManager
  return {
    log,
    moves,
    scrolled: () => scrollY,
    input: new Input(observer, pages, 1),
  }
}

describe('drag between elements a screen apart', () => {
  it('presses the source and drops on the target', async () => {
    const page = fakePage({
      1: { top: 100, height: 40 },
      2: { top: 3000, height: 40 },
    })
    await page.input.drag('e1', 'e2')
    await page.input.dragBackendNode(1, { element: 2 })
    expect(page.log).toEqual([
      'mousePressed node 1',
      'mouseReleased node 2',
      'mousePressed node 1',
      'mouseReleased node 2',
    ])
  })
})

describe('drop on a target', () => {
  it('moves over the target twice, as a page needs to accept the drop', async () => {
    const page = fakePage({
      1: { top: 10, height: 20 },
      2: { top: 700, height: 20 },
    })
    await page.input.drag('e1', 'e2')
    expect(page.moves.slice(-2)).toEqual(['node 2', 'node 2'])
  })
})

describe('scroll over an element', () => {
  it('brings an off-screen element into view so the wheel reaches it', async () => {
    const page = fakePage({ 1: { top: 3000, height: 300 } })
    await page.input.scroll('down', 3, 'e1')
    expect(page.log).toEqual(['mouseWheel node 1'])
  })

  it('uses the visible part of an element taller than the window', async () => {
    const page = fakePage({ 1: { top: 100, height: 9000 } })
    await page.input.scroll('down', 3, 'e1')
    expect(page.log).toEqual(['mouseWheel node 1'])
    expect(page.scrolled()).toBe(0)
  })
})
