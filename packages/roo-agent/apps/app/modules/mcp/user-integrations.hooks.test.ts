/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'

const values = new Map<string, unknown>()
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options?: { fallback?: unknown }) => ({
      getValue: async () =>
        values.has(key) ? values.get(key) : options?.fallback,
      setValue: async (value: unknown) => {
        values.set(key, value)
      },
      watch: () => () => {},
    }),
  },
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://127.0.0.1:9',
    isLoading: false,
  }),
}))

const { filterSignedInManagedServers, getUserMCPIntegrations } = await import(
  './user-integrations.hooks'
)

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('getUserMCPIntegrations', () => {
  it('throws when the server answers with an error instead of storing it', async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({ error: 'Failed to fetch user integrations' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as never
    await expect(getUserMCPIntegrations('http://127.0.0.1:9')).rejects.toThrow(
      'Failed to fetch user integrations',
    )
  })

  it('drops managed apps shown not signed in and keeps them when unknown', () => {
    const integrations = {
      integrations: [
        { name: 'Gmail', is_authenticated: true },
        { name: 'Slack', is_authenticated: false },
      ],
      count: 2,
    }
    expect(
      filterSignedInManagedServers(['Gmail', 'Slack'], integrations),
    ).toEqual(['Gmail'])
    expect(filterSignedInManagedServers(['Gmail', 'Slack'], undefined)).toEqual(
      ['Gmail', 'Slack'],
    )
  })
})
