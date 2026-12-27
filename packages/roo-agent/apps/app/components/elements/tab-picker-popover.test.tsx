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

const TABS = [
  { id: 1, title: 'One', url: 'https://one.example' },
  { id: 2, title: 'Two', url: 'https://two.example' },
]
mock.module('@/components/elements/available-tabs.hooks', () => ({
  useAvailableTabs: () => ({ tabs: TABS, allTabs: TABS, isLoading: false }),
}))
mock.module('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: unknown }) => children,
  PopoverAnchor: () => null,
  PopoverContent: ({ children }: { children: unknown }) => children,
  PopoverTrigger: ({ children }: { children: unknown }) => children,
}))
mock.module('@/components/ui/command', () => ({
  Command: ({ children }: { children: unknown }) => children,
  CommandEmpty: () => null,
  CommandGroup: ({ children }: { children: unknown }) => children,
  CommandInput: () => null,
  CommandItem: ({ children }: { children: unknown }) => children,
  CommandList: ({ children }: { children: unknown }) => children,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { TabPickerPopover } = await import('./tab-picker-popover')

let root: ReturnType<typeof createRoot>
let keyHandler: ((event: KeyboardEvent) => void) | undefined
let toggled: chrome.tabs.Tab[] = []
let closed = 0
const originalAddEventListener = document.addEventListener.bind(document)

beforeEach(async () => {
  toggled = []
  closed = 0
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
        selectedTabs: [],
        onToggleTab: (tab) => toggled.push(tab),
        onClose: () => {
          closed += 1
        },
        anchorRef: { current: null },
      }),
    ),
  )
})

afterEach(async () => {
  document.addEventListener = originalAddEventListener
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

function press(key: string, isComposing = false, keyCode = 0) {
  keyHandler?.({
    key,
    isComposing,
    keyCode,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as KeyboardEvent)
}

describe('TabPickerPopover mention keys', () => {
  it('does not pick a tab on Enter that confirms an IME candidate', () => {
    press('Enter', true, 229)
    expect(toggled).toEqual([])
    expect(closed).toBe(0)

    press('Enter')
    expect(toggled).toEqual([TABS[0] as chrome.tabs.Tab])
  })
})
