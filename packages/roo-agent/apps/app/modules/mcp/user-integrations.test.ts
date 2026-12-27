import { describe, expect, it, mock } from 'bun:test'

mock.module('@/lib/mcp/mcpServerStorage', () => ({
  mcpServerStorage: {
    getValue: async () => [
      {
        id: '1',
        displayName: 'Gmail',
        type: 'managed',
        managedServerName: 'Gmail',
      },
    ],
  },
}))
mock.module('@/lib/declined-apps/storage', () => ({
  forgetDeclinedApps: async () => {},
}))

const { getUserMCPIntegrations } = await import('./user-integrations.hooks')

describe('user integrations request', () => {
  it('fails instead of returning an error body as a signed-out list', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json(
        { error: 'Failed to fetch user integrations' },
        { status: 500 },
      )) as unknown as typeof fetch
    try {
      await expect(
        getUserMCPIntegrations('http://server.test'),
      ).rejects.toThrow()
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
