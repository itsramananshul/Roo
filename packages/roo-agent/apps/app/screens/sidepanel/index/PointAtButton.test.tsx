/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

function keydown(key: string): Event {
  const event = new dom.window.Event('keydown', {
    bubbles: true,
    cancelable: true,
  })
  Object.defineProperty(event, 'key', { value: key })
  return event
}

let pointing = true
let cancelled = 0
mock.module('@/modules/chat/point-at.hooks', () => ({
  usePointAt: () => ({
    pointing,
    point: async () => ({ status: 'cancelled' }),
    cancel: async () => {
      cancelled += 1
    },
  }),
}))
mock.module('sonner', () => ({
  toast: { error: () => {} },
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { PointAtButton } = await import('./PointAtButton')

let root: ReturnType<typeof createRoot>

beforeEach(async () => {
  pointing = true
  cancelled = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(PointAtButton, {
        input: '',
        onInputChange: () => {},
        onAddFiles: () => {},
      }),
    ),
  )
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('Point at it from the panel', () => {
  it('cancels the picker when Escape is pressed in the panel', async () => {
    await act(async () => {
      window.dispatchEvent(keydown('Escape'))
    })
    expect(cancelled).toBe(1)
  })

  it('goes on when Escape closed a menu or ended a composition', async () => {
    const handled = keydown('Escape')
    handled.preventDefault()
    const composing = Object.assign(keydown('Escape'), { isComposing: true })
    await act(async () => {
      window.dispatchEvent(handled)
      window.dispatchEvent(composing)
    })
    expect(cancelled).toBe(0)
  })

  it('leaves other keys alone', async () => {
    await act(async () => {
      window.dispatchEvent(keydown('a'))
    })
    expect(cancelled).toBe(0)
  })

  it('does nothing on Escape when not pointing', async () => {
    pointing = false
    await act(async () =>
      root.render(
        createElement(PointAtButton, {
          input: '',
          onInputChange: () => {},
          onAddFiles: () => {},
        }),
      ),
    )
    await act(async () => {
      window.dispatchEvent(keydown('Escape'))
    })
    expect(cancelled).toBe(0)
  })
})
