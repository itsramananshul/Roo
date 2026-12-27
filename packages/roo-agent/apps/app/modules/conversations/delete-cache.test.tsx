/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { act, createElement } from 'react'
import type { Root } from 'react-dom/client'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})

const SERVER = 'http://127.0.0.1:9'
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (_key: string, options?: { fallback?: unknown }) => ({
      getValue: async () => options?.fallback,
      setValue: async () => {},
      watch: () => () => {},
    }),
  },
}))
const realAgentServerUrlHelpers = await import(
  '@/modules/browser/agent-server-url.helpers'
)
mock.module('@/modules/browser/agent-server-url.helpers', () => ({
  ...realAgentServerUrlHelpers,
  resolveAgentServerUrl: async () => SERVER,
}))
mock.module('@/lib/execution-history/storage', () => ({
  removeConversationExecutionHistory: async () => {},
}))

const { createRoot } = await import('react-dom/client')
const { CHAT_PLATFORM_QUERY_KEYS } = await import(
  '@/modules/chat/chat-platform-queries'
)
const { useDeleteServerConversation } = await import('./conversations.hooks')
const { useBrowsingMemoryMutations } = await import(
  '@/modules/browsing-memory/browsing-memory.hooks'
)

type DeleteConversation = ReturnType<typeof useDeleteServerConversation>
type BrowsingMutations = ReturnType<typeof useBrowsingMemoryMutations>

let deleteConversation: DeleteConversation | undefined
let browsing: BrowsingMutations | undefined

function Probe() {
  deleteConversation = useDeleteServerConversation()
  browsing = useBrowsingMemoryMutations()
  return null
}

const originalFetch = globalThis.fetch
let root: Root

beforeEach(() => {
  deleteConversation = undefined
  browsing = undefined
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/conversations/c1')) {
      return Response.json({ deleted: true })
    }
    if (url.includes('/conversations')) {
      return Response.json({ conversations: [] })
    }
    if (url.includes('/browsing-memory/pages')) {
      return Response.json({ deleted: 2 })
    }
    return Response.json({})
  }) as typeof fetch
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
  globalThis.fetch = originalFetch
})

async function mount(cache = new QueryClient()) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: cache },
        createElement(Probe),
      ),
    )
  })
  return cache
}

describe('cached results after deleting', () => {
  it('removes a deleted chat from searches and cached messages', async () => {
    const cache = new QueryClient()
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.search('secretword'), [
      { conversationId: 'c1', snippet: 'SECRETWORD' },
    ])
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.storedMessages('c1'), [
      { text: 'SECRETWORD' },
    ])
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.conversation('c1'), {
      sourceId: 'other',
    })
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.executionSteps('c1'), ['step'])
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.steers('c1'), ['steer'])
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.storedMessages('c2'), [
      { text: 'keep' },
    ])
    await mount(cache)

    await act(async () => {
      await deleteConversation?.mutateAsync('c1')
    })

    expect(
      cache.getQueryData(CHAT_PLATFORM_QUERY_KEYS.search('secretword')),
    ).toBeUndefined()
    expect(
      cache.getQueryData(CHAT_PLATFORM_QUERY_KEYS.storedMessages('c1')),
    ).toBeUndefined()
    expect(
      cache.getQueryData(CHAT_PLATFORM_QUERY_KEYS.conversation('c1')),
    ).toBeUndefined()
    expect(
      cache.getQueryData(CHAT_PLATFORM_QUERY_KEYS.executionSteps('c1')),
    ).toBeUndefined()
    expect(
      cache.getQueryData(CHAT_PLATFORM_QUERY_KEYS.steers('c1')),
    ).toBeUndefined()
    expect(
      cache.getQueryData<{ text: string }[]>(
        CHAT_PLATFORM_QUERY_KEYS.storedMessages('c2'),
      ),
    ).toEqual([{ text: 'keep' }])
  })

  it('removes remembered pages from cached searches when they are deleted', async () => {
    const cache = new QueryClient()
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.search('secretword'), [
      { pages: [{ id: 'p1', title: 'SECRETWORD page' }] },
    ])
    cache.setQueryData(CHAT_PLATFORM_QUERY_KEYS.storedMessages('c2'), [
      { text: 'keep' },
    ])
    await mount(cache)

    await act(async () => {
      await browsing?.deleteAll.mutateAsync()
    })

    expect(
      cache.getQueryData(CHAT_PLATFORM_QUERY_KEYS.search('secretword')),
    ).toBeUndefined()
    expect(
      cache.getQueryData<{ text: string }[]>(
        CHAT_PLATFORM_QUERY_KEYS.storedMessages('c2'),
      ),
    ).toEqual([{ text: 'keep' }])
  })
})
