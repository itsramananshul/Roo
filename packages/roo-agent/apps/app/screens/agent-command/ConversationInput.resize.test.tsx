/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const dom = parseHTML('<!doctype html><html><body></body></html>')
const observers: Array<{ callback: () => void; disconnected: boolean }> = []
class FakeResizeObserver {
  private entry: { callback: () => void; disconnected: boolean }
  constructor(callback: () => void) {
    this.entry = { callback, disconnected: false }
    observers.push(this.entry)
  }
  observe() {}
  disconnect() {
    this.entry.disconnected = true
  }
}
Object.assign(globalThis, {
  matchMedia: () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }),
  window: Object.assign(dom.window, { event: undefined }),
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  ResizeObserver: FakeResizeObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
})

mock.module('@/components/chat/ChatProviderSelector', () => ({
  ChatProviderSelector: () => null,
}))
mock.module('@/components/elements/AppSelector', () => ({
  AppSelector: () => null,
}))
mock.module('@/components/elements/tab-picker-popover', () => ({
  TabPickerPopover: () => null,
}))
mock.module('@/components/elements/workspace-selector', () => ({
  WorkspaceSelector: () => null,
}))
mock.module('@/modules/mcp/user-integrations.hooks', () => ({
  useGetUserMCPIntegrations: () => ({ data: undefined }),
}))
mock.module('@/modules/workspace/workspace.hooks', () => ({
  useWorkspace: () => ({ selectedFolder: null }),
}))
mock.module('@/lib/mcp/mcpServerStorage', () => ({
  useMcpServers: () => ({ servers: [] }),
}))
mock.module('@/screens/sidepanel/index/ChatAccessModeToggle', () => ({
  ChatAccessModeToggle: () => null,
}))

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ConversationInput } = await import('./ConversationInput')

let height = 80
let width = 400
Object.defineProperties(dom.HTMLElement.prototype, {
  scrollHeight: { get: () => height, configurable: true },
  clientWidth: { get: () => width, configurable: true },
})

let root: ReturnType<typeof createRoot>

beforeEach(() => {
  observers.length = 0
  height = 80
  width = 400
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
})

describe('ConversationInput box height', () => {
  it('grows again when the window gets narrower without another redraw', async () => {
    await act(async () =>
      root.render(
        createElement(ConversationInput, {
          onSend: async () => true,
          streaming: false,
          variant: 'home',
        }),
      ),
    )
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.style.height).toBe('80px')
    expect(textarea.style.overflowY).toBe('hidden')

    // The same text wraps into more lines because the box is narrower.
    height = 128
    width = 280
    await act(async () => {
      observers.at(-1)?.callback()
    })

    expect(textarea.style.height).toBe('128px')
    expect(textarea.style.overflowY).toBe('hidden')
  })
})
