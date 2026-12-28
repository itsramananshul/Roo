import { afterEach, describe, expect, it, mock } from 'bun:test'
import { probeCustomMcpServer } from './custom-server-probe'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

describe('probeCustomMcpServer', () => {
  it('asks the server and returns whether the custom app answered', async () => {
    const fetchMock = mock(async () => Response.json({ ok: true }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    expect(
      await probeCustomMcpServer(
        'http://127.0.0.1:9100',
        'https://app.test/mcp',
      ),
    ).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:9100/mcp-manager/probe',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ url: 'https://app.test/mcp' }),
      }),
    )
  })

  it('returns false when the server says it did not answer or the request fails', async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ ok: false }),
    ) as unknown as typeof fetch
    expect(await probeCustomMcpServer('http://x', 'https://app.test/mcp')).toBe(
      false,
    )
    globalThis.fetch = mock(async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await probeCustomMcpServer('http://x', 'https://app.test/mcp')).toBe(
      false,
    )
  })
})
