/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

const { createRoot } = await import('react-dom/client')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { useKlavisApiKey } = await import('./klavis-api-key.hooks')
const { useGetUserMCPIntegrations, INTEGRATIONS_QUERY_KEY } = await import(
  './user-integrations.hooks'
)

let key: ReturnType<typeof useKlavisApiKey>
let integrations: ReturnType<typeof useGetUserMCPIntegrations>

function Probe() {
  key = useKlavisApiKey()
  integrations = useGetUserMCPIntegrations()
  return null
}

const originalFetch = globalThis.fetch
let root: Root
let currentKey = 'old'

beforeEach(() => {
  stored.clear()
  currentKey = 'old'
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith(`${SERVER}/klavis/user-integrations`)) {
      return Response.json({
        integrations: [
          { name: 'Gmail', is_authenticated: currentKey === 'old' },
        ],
        count: 1,
      })
    }
    if (url === `${SERVER}/klavis/api-key`) {
      if (init?.method === 'PUT') {
        currentKey = 'new'
        return Response.json({
          configured: true,
          source: 'settings',
          connection: 'own-key',
          status: { state: 'connecting' },
        })
      }
      return Response.json({
        configured: false,
        source: null,
        status: { state: 'stopped' },
      })
    }
    return new Response('not found', { status: 404 })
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

async function render(client: InstanceType<typeof QueryClient>) {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(Probe)),
    )
  })
  await act(async () => Bun.sleep(30))
}

describe('saving a Klavis API key', () => {
  it('reloads the connected apps sign-ins for the new account', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, networkMode: 'always' } },
    })
    await render(client)
    expect(client.getQueryData([INTEGRATIONS_QUERY_KEY, SERVER])).toEqual({
      integrations: [{ name: 'Gmail', is_authenticated: true }],
      count: 1,
    })

    await act(async () => {
      await key.save.mutateAsync('mykey-1')
      await Bun.sleep(30)
    })
    expect(integrations.data).toEqual({
      integrations: [{ name: 'Gmail', is_authenticated: false }],
      count: 1,
    })
  })
})
