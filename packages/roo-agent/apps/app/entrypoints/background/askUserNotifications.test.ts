/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'

const CHAT = '00000000-0000-4000-8000-00000000000a'

type Click = (id: string) => void
const clicks: Click[] = []
/** Open tabs with their window, the active one, and tabs with an open panel. */
let tabs: Record<number, number> = {}
let activeTab = 0
let openPanels = new Set<number>()
let views: Record<string, unknown> = {}
/** What the click did, in order. */
let done: unknown[] = []

mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options?: { fallback?: unknown }) => ({
      getValue: async () =>
        key.endsWith('conversation_views') ? views : options?.fallback,
      setValue: async (value: { tabId: number; conversationId: string }) => {
        done.push({ tell: value.tabId, conversation: value.conversationId })
      },
    }),
  },
}))
mock.module('@/lib/browser/helpers', () => ({
  // No server: the question stream is not part of these tests.
  getAgentServerUrl: () => new Promise(() => {}),
}))
mock.module('@/lib/log-error', () => ({ logError: () => {} }))
mock.module('@/lib/browser/toggleSidePanel', () => ({
  isSidePanelOpen: async (tabId: number) => openPanels.has(tabId),
  openSidePanel: async ({ tabId }: { tabId: number }) => {
    done.push({ openPanel: tabId })
    return { opened: true }
  },
}))

const realChrome = Reflect.get(globalThis, 'chrome')
Reflect.set(globalThis, 'chrome', {
  notifications: {
    clear: async () => true,
    onClicked: { addListener: (click: Click) => clicks.push(click) },
    onButtonClicked: { addListener: () => {} },
  },
  alarms: {
    get: async () => ({}),
    onAlarm: { addListener: () => {} },
  },
  tabs: {
    get: async (id: number) => {
      if (!(id in tabs)) throw new Error('No tab with id')
      return { id, windowId: tabs[id] }
    },
    query: async () => [{ id: activeTab, windowId: tabs[activeTab] }],
    update: async () => {},
  },
  windows: { update: async () => {} },
})
afterAll(() => Reflect.set(globalThis, 'chrome', realChrome))

const { askUserNotifications } = await import('./askUserNotifications')
askUserNotifications()

async function click(conversationId: string, pageTab: number | '' = '') {
  for (const listener of clicks)
    listener(`ask-user:q1|${conversationId}|${pageTab}`)
  await Bun.sleep(5)
}

beforeEach(() => {
  tabs = { 1: 10, 2: 10 }
  activeTab = 2
  openPanels = new Set()
  views = { 1: { tabId: 1, conversationId: CHAT, runId: 'r1' } }
  done = []
})

describe('a click on the notification of a question', () => {
  it('opens the panel of the tab that has the chat', async () => {
    await click(CHAT)
    expect(done).toEqual([{ openPanel: 1 }])
  })

  it('opens the chat in the current tab when its own tab was closed', async () => {
    tabs = { 2: 10 }
    views = {}
    await click(CHAT)
    expect(done).toEqual([{ tell: 2, conversation: CHAT }, { openPanel: 2 }])
  })

  it('opens the chat in the tab the question is about', async () => {
    tabs = { 2: 10, 3: 11 }
    views = {}
    await click(CHAT, 3)
    expect(done).toEqual([{ tell: 3, conversation: CHAT }, { openPanel: 3 }])
  })

  it('goes back to the chat in a panel that is open', async () => {
    // It may show the history or another chat by now.
    openPanels = new Set([1])
    await click(CHAT)
    expect(done).toEqual([{ tell: 1, conversation: CHAT }, { openPanel: 1 }])
  })

  it('only opens the panel for a question without a chat', async () => {
    views = {}
    await click('')
    expect(done).toEqual([{ openPanel: 2 }])
  })
})
