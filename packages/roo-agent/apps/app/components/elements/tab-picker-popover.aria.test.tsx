/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
class IdleObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.assign(globalThis, {
  window: Object.assign(dom.window, {
    event: undefined,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
  }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
  MutationObserver: dom.MutationObserver,
  ResizeObserver: IdleObserver,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  IS_REACT_ACT_ENVIRONMENT: true,
})
Object.assign(dom.HTMLElement.prototype, {
  scrollIntoView() {},
  hasPointerCapture: () => false,
  releasePointerCapture() {},
  setPointerCapture() {},
})
Object.assign(dom, { activeElement: dom.document.body })

const TABS = [
  { id: 1, title: 'One', url: 'https://one.example' },
  { id: 2, title: 'Two', url: 'https://two.example' },
]
mock.module('@/components/elements/available-tabs.hooks', () => ({
  useAvailableTabs: () => ({ tabs: TABS, allTabs: TABS, isLoading: false }),
}))
mock.module('@/components/ui/popover', () => ({
  Popover: ({ children }: { children?: unknown }) => children,
  PopoverAnchor: () => null,
  PopoverContent: ({ children }: { children?: unknown }) => children,
  PopoverTrigger: ({ children }: { children?: unknown }) => children,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { TabPickerPopover } = await import('./tab-picker-popover')

let root: ReturnType<typeof createRoot>
let keyHandler: ((event: KeyboardEvent) => void) | undefined
let toggled: chrome.tabs.Tab[] = []
const activeId = { current: undefined as string | undefined }
const originalAddEventListener = document.addEventListener.bind(document)

beforeEach(async () => {
  toggled = []
  activeId.current = undefined
  keyHandler = undefined
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
  ) => {
    if (type === 'keydown') keyHandler = listener as typeof keyHandler
    return originalAddEventListener(type, listener)
  }) as typeof document.addEventListener
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      createElement(TabPickerPopover, {
        variant: 'mention',
        isOpen: true,
        filterText: '',
        selectedTabs: [TABS[0] as chrome.tabs.Tab],
        onToggleTab: (tab) => toggled.push(tab),
        onClose: () => {},
        anchorRef: { current: null },
        onActiveOptionChange: (id) => {
          activeId.current = id
        },
      }),
    ),
  )
})

afterEach(async () => {
  document.addEventListener = originalAddEventListener
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('TabPickerPopover accessibility', () => {
  it('reports the highlighted option and the attached tabs', () => {
    const options = [...document.querySelectorAll('[role="option"]')]
    expect(options).toHaveLength(2)
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
    expect(options[1]?.getAttribute('aria-selected')).toBe('false')
    expect(activeId.current).toBe('tab-option-1')

    const checkboxes = [
      ...document.querySelectorAll('input[type="checkbox"]'),
    ] as HTMLInputElement[]
    expect(checkboxes[0]?.checked).toBe(true)
    expect(checkboxes[1]?.checked).toBe(false)

    act(() => {
      keyHandler?.({
        key: 'ArrowDown',
        preventDefault() {},
        stopPropagation() {},
      } as unknown as KeyboardEvent)
    })
    const after = [...document.querySelectorAll('[role="option"]')]
    expect(after[0]?.getAttribute('aria-selected')).toBe('false')
    expect(after[1]?.getAttribute('aria-selected')).toBe('true')
    expect(activeId.current).toBe('tab-option-2')
  })
})
