/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { StarterPromptEditor } = await import('./StarterPromptEditor')

let root: ReturnType<typeof createRoot>
let cancelled = 0

beforeEach(async () => {
  cancelled = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(StarterPromptEditor, {
        prompts: [
          { display: 'One', prompt: 'First prompt' },
          { display: 'Two', prompt: 'Second prompt' },
          { display: 'Three', prompt: 'Third prompt' },
        ],
        onSave: async () => {},
        onCancel: () => {
          cancelled += 1
        },
      }),
    ),
  )
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('StarterPromptEditor Escape', () => {
  it('only cancels the prompt editor when not composing a word', async () => {
    const form = document.querySelector('form') as HTMLElement
    const key = Object.keys(form).find((each) =>
      each.startsWith('__reactProps$'),
    )
    const onKeyDown = (
      form as unknown as Record<string, { onKeyDown: (event: unknown) => void }>
    )[key ?? ''].onKeyDown
    const press = (isComposing: boolean) =>
      onKeyDown({
        key: 'Escape',
        nativeEvent: { isComposing },
        preventDefault() {},
        stopPropagation() {},
      })

    await act(async () => press(true))
    expect(cancelled).toBe(0)

    await act(async () => press(false))
    expect(cancelled).toBe(1)
  })
})
