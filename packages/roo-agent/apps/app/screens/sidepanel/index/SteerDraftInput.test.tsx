/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { SteerDraftInput } = await import('./SteerDraftInput')

let root: ReturnType<typeof createRoot>
let done: Array<string | null>

/** The handlers React attached to the element. */
function handlers(selector: string) {
  const element = document.querySelector(selector) as HTMLElement
  const key = Object.keys(element).find((each) =>
    each.startsWith('__reactProps$'),
  )
  return (
    element as unknown as Record<
      string,
      Record<string, (event: unknown) => void>
    >
  )[key ?? '']
}

async function mount(initial: string) {
  done = []
  await act(async () =>
    root.render(
      createElement(SteerDraftInput, {
        initial,
        onDone: (text: string | null) => done.push(text),
      }),
    ),
  )
}

beforeEach(() => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('editing a waiting message', () => {
  it('keeps several lines and saves them with Enter', async () => {
    const initial = 'first line\nsecond line\nthird line'
    await mount(initial)
    const field = document.querySelector(
      'textarea',
    ) as HTMLTextAreaElement | null
    expect(field).not.toBeNull()
    if (!field) return
    expect(field.value).toBe(initial)

    await act(async () =>
      handlers('textarea').onChange({
        target: { value: `${initial}!` },
      }),
    )
    let prevented = false
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {
          prevented = true
        },
      }),
    )
    expect(prevented).toBe(true)
    expect(done).toEqual([`${initial}!`])
  })

  it('adds a line on Shift+Enter instead of saving', async () => {
    await mount('first line\nsecond line')
    let prevented = false
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Enter',
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {
          prevented = true
        },
      }),
    )
    expect(prevented).toBe(false)
    expect(done).toEqual([])
  })

  it('cancels with Escape', async () => {
    await mount('one line')
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Escape',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {},
      }),
    )
    expect(done).toEqual([null])
  })

  it.each([
    ['Cmd+Enter', { metaKey: true, ctrlKey: false }],
    ['Ctrl+Enter', { metaKey: false, ctrlKey: true }],
  ])('saves edited text with %s', async (_name, keys) => {
    await mount('one line')
    await act(async () =>
      handlers('textarea').onChange({
        target: { value: 'one line changed' },
      }),
    )
    let prevented = false
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Enter',
        shiftKey: false,
        ...keys,
        nativeEvent: { isComposing: false },
        preventDefault: () => {
          prevented = true
        },
      }),
    )
    expect(prevented).toBe(true)
    expect(done).toEqual(['one line changed'])
  })

  it('does not save Enter that confirms an input method candidate', async () => {
    await mount('日本語')
    let prevented = false
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        nativeEvent: { isComposing: true },
        preventDefault: () => {
          prevented = true
        },
      }),
    )
    expect(prevented).toBe(false)
    expect(done).toEqual([])
  })

  it('does not cancel with Escape that dismisses an input method candidate', async () => {
    await mount('日本語')
    await act(async () =>
      handlers('textarea').onKeyDown({
        key: 'Escape',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        nativeEvent: { isComposing: true },
        preventDefault: () => {},
      }),
    )
    expect(done).toEqual([])
  })
})
