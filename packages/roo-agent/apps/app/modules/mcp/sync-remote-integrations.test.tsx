/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { dehydrate } from '@tanstack/react-query'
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

const stored = new Map<string, unknown>()
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options?: { fallback?: unknown }) => ({
      getValue: async () =>
        structuredClone(
          stored.has(key) ? stored.get(key) : (options?.fallback ?? null),
        ),
      setValue: async (value: unknown) => {
        stored.set(key, structuredClone(value))
      },
      watch: () => () => {},
    }),
  },
}))

const SERVER = 'http://127.0.0.1:9'
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: SERVER, isLoading: false, error: null }),
}))
mock.module('@/modules/mcp/managed-mcp-servers.hooks', () => ({
  useGetMCPServersList: () => ({
    data: { servers: [{ name: 'Gmail', description: 'Mail' }], count: 1 },
    isLoading: false,
  }),
}))

const { createRoot } = await import('react-dom/client')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { createQueryClient } = await import('@/lib/query/query-client')
const { INTEGRATIONS_QUERY_KEY } = await import('./user-integrations.hooks')
const { useSyncRemoteIntegrations } = await import(
  './sync-remote-integrations.hooks'
)

let sync: ReturnType<typeof useSyncRemoteIntegrations> | undefined

function Probe() {
  sync = useSyncRemoteIntegrations()
  return null
}

const originalFetch = globalThis.fetch
let answer: (url: string) => Response | Promise<Response>
let root: Root

beforeEach(() => {
  stored.clear()
  sync = undefined
  answer = () => Response.json({ integrations: [], count: 0 })
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    answer(String(input))) as typeof fetch
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host as unknown as Element)
})

afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ''
  globalThis.fetch = originalFetch
})

async function render(client = createQueryClient(), wait = 30) {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(Probe)),
    )
  })
  await act(async () => Bun.sleep(wait))
  return client
}

describe('remote integrations syncing', () => {
  it('does not add a removed app back from an older cached list', async () => {
    const client = createQueryClient()
    client.setQueryData([INTEGRATIONS_QUERY_KEY, SERVER], {
      integrations: [{ name: 'Gmail', is_authenticated: true }],
      count: 1,
    })
    let release = () => {}
    answer = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(Response.json({ integrations: [], count: 0 }))
      })

    await render(client, 20)
    const local = () => JSON.stringify(stored.get('local:mcpServers') ?? [])
    expect(local()).not.toContain('Gmail')

    await act(async () => {
      release()
      await Bun.sleep(20)
    })
    expect(local()).not.toContain('Gmail')
  })

  it('keeps the integrations list out of the cache on disk', async () => {
    answer = () =>
      Response.json({
        integrations: [{ name: 'Gmail', is_authenticated: true }],
        count: 1,
      })
    const client = await render()
    expect(JSON.stringify(dehydrate(client))).not.toContain('Gmail')
  })

  it('finishes syncing when the list fails so chat can still send', async () => {
    answer = () =>
      Response.json(
        { error: 'Failed to fetch user integrations' },
        { status: 500 },
      )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, networkMode: 'always' } },
    })
    await render(client, 50)
    expect(sync).toEqual({ isSyncing: false, hasSynced: true })
  })
})
