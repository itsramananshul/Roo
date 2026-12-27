import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { createElement, type FC } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

let serversList: {
  data?: { servers: { name: string; description: string }[] }
  isLoading: boolean
}

const trigger = { trigger: async () => ({}), isMutating: false }
let mcpServers: unknown[] = []
let integrationState = {
  data: undefined as
    | { integrations: { name: string; is_authenticated: boolean }[] }
    | undefined,
  isLoading: false,
  mutate: () => {},
}

mock.module('@/lib/mcp/mcpServerStorage', () => ({
  useMcpServers: () => ({
    servers: mcpServers,
    addServer: () => {},
    removeServer: () => {},
  }),
}))
mock.module('@/modules/mcp/add-managed-server.hooks', () => ({
  useAddManagedServer: () => trigger,
}))
mock.module('@/modules/mcp/remove-managed-server.hooks', () => ({
  useRemoveManagedServer: () => trigger,
}))
mock.module('@/modules/mcp/submit-api-key.hooks', () => ({
  useSubmitApiKey: () => trigger,
}))
mock.module('@/modules/mcp/sync-remote-integrations.hooks', () => ({
  useSyncRemoteIntegrations: () => {},
}))
mock.module('@/modules/mcp/user-integrations.hooks', () => ({
  useGetUserMCPIntegrations: () => integrationState,
}))
mock.module('@/modules/mcp/managed-mcp-servers.hooks', () => ({
  useGetMCPServersList: () => serversList,
}))
mock.module('./KlavisApiKeyCard', () => ({ KlavisApiKeyCard: () => null }))

const { ConnectMCP } = (await import('./ConnectMCP')) as { ConnectMCP: FC }

const render = () => renderToStaticMarkup(createElement(ConnectMCP))

beforeEach(() => {
  serversList = { data: undefined, isLoading: false }
  mcpServers = []
  integrationState = { data: undefined, isLoading: false, mutate: () => {} }
})

describe('ConnectMCP built-in apps', () => {
  // The page passed isLoading={false}, so every visit opened on "could not be
  // loaded" until the list arrived.
  it('says the list is loading while it is fetched, not that it failed', () => {
    serversList = { data: undefined, isLoading: true }
    const html = render()

    expect(html).toContain('Loading…')
    expect(html).not.toContain('The app list could not be loaded')
  })

  it('says the list could not be loaded when the fetch is over without one', () => {
    expect(render()).toContain('The app list could not be loaded')
  })

  it('counts the apps once they arrive', () => {
    serversList = {
      data: { servers: [{ name: 'Gmail', description: 'Mail' }] },
      isLoading: false,
    }

    expect(render()).toContain('1 app available')
  })

  it('does not offer to sign in again when the app list failed to load', () => {
    mcpServers = [
      {
        id: '1',
        displayName: 'Gmail',
        type: 'managed',
        managedServerName: 'Gmail',
      },
    ]
    integrationState = { data: undefined, isLoading: false, mutate: () => {} }

    expect(render()).not.toContain('Authenticate')
  })
})
