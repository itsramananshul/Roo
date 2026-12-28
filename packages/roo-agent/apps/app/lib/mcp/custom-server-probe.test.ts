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

  it('returns false only when the app itself did not answer', async () => {
    const answers = async (answer: () => Response) => {
      globalThis.fetch = mock(async () => answer()) as unknown as typeof fetch
      return await probeCustomMcpServer('http://x', 'https://app.test/mcp')
    }
    expect(await answers(() => Response.json({ ok: false }))).toBe(false)
    expect(
      await answers(() => new Response('', { status: 500 })),
    ).toBeUndefined()
    expect(
      await answers(() => {
        throw new TypeError('offline')
      }),
    ).toBeUndefined()
  })
})
