import { describe, expect, it, spyOn } from 'bun:test'
import {
  buildInternalBrowserMcpSpec,
  connectMcpClient,
} from '../../src/agent/mcp-builder'
import { ROO_TOOL_LEASE_HEADER } from '../../src/api/routes/mcp'
import { logger } from '../../src/lib/logger'

describe('buildInternalBrowserMcpSpec', () => {
  it('builds the required read-only loopback MCP connection', () => {
    expect(
      buildInternalBrowserMcpSpec({
        serverPort: 32123,
        leaseToken: 'lease-token',
        readOnly: true,
      }),
    ).toEqual({
      name: 'roo',
      url: 'http://127.0.0.1:32123/mcp?structured=1&read_only=1',
      transport: 'streamable-http',
      headers: { [ROO_TOOL_LEASE_HEADER]: 'lease-token' },
      required: true,
    })
  })

  it('does not request the narrow catalogue for an agent-mode lease', () => {
    expect(
      buildInternalBrowserMcpSpec({
        serverPort: 32123,
        leaseToken: 'lease-token',
        readOnly: false,
      }).url,
    ).toBe('http://127.0.0.1:32123/mcp?structured=1')
  })

  it('logs only the origin of a custom MCP server address', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const create = (() =>
        Promise.reject(new Error('refused'))) as unknown as NonNullable<
        Parameters<typeof connectMcpClient>[1]
      >['create']
      const result = await connectMcpClient(
        {
          name: 'zap',
          url: 'http://127.0.0.1:39400/mcp-secret/s/FAKE-PATH-TOKEN/mcp?api_key=FAKE-QUERY-TOKEN',
          transport: 'streamable-http',
        },
        { create, timeoutMs: 100 },
      )
      expect(result).toBeNull()
      expect(warn).toHaveBeenCalled()
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toContain('http://127.0.0.1:39400')
      expect(logged).not.toContain('FAKE-PATH-TOKEN')
      expect(logged).not.toContain('FAKE-QUERY-TOKEN')
    } finally {
      warn.mockRestore()
    }
  })
})
