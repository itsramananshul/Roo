import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const stored = new Map<string, unknown>()
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: (key: string, options: { fallback: unknown }) => ({
      getValue: async () => stored.get(key) ?? options.fallback,
      setValue: async (value: unknown) => {
        stored.set(key, value)
      },
      watch: () => () => {},
    }),
  },
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: 'http://server.test' }),
}))

const { declinedAppsStorage } = await import('./storage')
const { useMcpServers } = await import('@/lib/mcp/mcpServerStorage')
const { getUserMCPIntegrations } = await import(
  '@/modules/mcp/user-integrations.hooks'
)

const realFetch = globalThis.fetch
let integrations: { name: string; is_authenticated: boolean }[]

beforeEach(async () => {
  stored.clear()
  // What "Do it manually" on the connect cards leaves behind.
  await declinedAppsStorage.setValue(['Gmail', 'Slack'])
  integrations = []
  globalThis.fetch = (async () =>
    Response.json({ integrations, count: integrations.length })) as never
})
afterEach(() => {
  globalThis.fetch = realFetch
})

describe('declined apps', () => {
  it('drops an app once the user connects it', async () => {
    let mcp: ReturnType<typeof useMcpServers> | undefined
    const Probe = () => {
      mcp = useMcpServers()
      return null
    }
    renderToStaticMarkup(createElement(Probe))

    await mcp?.addServer({
      id: '1',
      displayName: 'Gmail',
      type: 'managed',
      managedServerName: 'Gmail',
    })

    expect(await declinedAppsStorage.getValue()).toEqual(['Slack'])
  })

  it('drops an app that was already connected when Roo checks', async () => {
    integrations = [
      { name: 'Gmail', is_authenticated: true },
      { name: 'Slack', is_authenticated: false },
    ]

    await getUserMCPIntegrations('http://server.test')

    expect(await declinedAppsStorage.getValue()).toEqual(['Slack'])
  })
})
