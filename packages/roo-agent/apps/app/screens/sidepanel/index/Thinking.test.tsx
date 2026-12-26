/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which text the browser may hold in place while finished thoughts fold up.
 * The holding itself is the browser's scroll anchoring, which has no layout
 * to work on here.
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'
import type { Root } from 'react-dom/client'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  HTMLIFrameElement: dom.HTMLIFrameElement ?? class {},
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: () => ({}),
  requestAnimationFrame: (callback: (time: number) => void) =>
    setTimeout(() => callback(performance.now()), 1),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
})
mock.module('streamdown', () => ({
  Streamdown: ({ children }: { children: string }) => children,
  defaultRehypePlugins: {},
}))
mock.module('@/components/ai-elements/shimmer', () => ({
  Shimmer: ({ children }: { children: string }) => children,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { Thinking } = await import('./Thinking')

let root: Root

/** Thoughts that have just finished, `top` px below the transcript's top. */
async function finishThinking(top: number) {
  const container = document.createElement('div')
  container.setAttribute('role', 'log')
  document.body.appendChild(container)
  container.getBoundingClientRect = () => ({ top: 60 }) as DOMRect
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(Thinking, { text: 'hm', isStreaming: true }))
  })
  const block = container.querySelector<HTMLElement>(
    '[data-slot="collapsible"]',
  )
  if (!block) throw new Error('No thoughts are shown')
  block.getBoundingClientRect = () => ({ top: 60 + top }) as DOMRect
  await act(async () => {
    root.render(createElement(Thinking, { text: 'hm', isStreaming: false }))
  })
  return block
}

/** They fold a second after they are finished. */
async function untilFolded(block: HTMLElement) {
  await act(async () => {
    for (let i = 0; i < 100 && block.dataset.state !== 'closed'; i++) {
      await Bun.sleep(20)
    }
  })
  expect(block.dataset.state).toBe('closed')
}

const anchor = (block: HTMLElement) =>
  block.style.getPropertyValue('overflow-anchor')

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
})

describe('thoughts folding up', () => {
  it('leave holding the place to the text below when they began further up', async () => {
    const block = await finishThinking(-800)
    expect(anchor(block)).toBe('')
    await untilFolded(block)
    expect(anchor(block)).toBe('none')
    // Opened again later, they count like any other text.
    await act(async () => {
      await Bun.sleep(1_100)
    })
    expect(anchor(block)).toBe('')
  })

  it('keep their heading in place when it is in view', async () => {
    const block = await finishThinking(20)
    await untilFolded(block)
    expect(anchor(block)).toBe('')
  })
})
