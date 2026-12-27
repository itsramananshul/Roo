import { afterEach, describe, expect, it } from 'bun:test'
import { detectMcpTransport } from '../../src/lib/mcp-transport-detect'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
  cleanups.push(() => server.stop(true))
  return `http://127.0.0.1:${server.port}/mcp`
}

describe('MCP transport detection', () => {
  it('tries streamable HTTP when the probe times out', async () => {
    const url = serve(() => new Promise<Response>(() => {}))
    expect(await detectMcpTransport(url, 30)).toBe('streamable-http')
  })

  it('tries streamable HTTP after a server error', async () => {
    const url = serve(() => new Response('unavailable', { status: 503 }))
    expect(await detectMcpTransport(url)).toBe('streamable-http')
  })

  it('falls back to SSE when HTTP rejects the request', async () => {
    const url = serve(() => new Response('method not allowed', { status: 405 }))
    expect(await detectMcpTransport(url)).toBe('sse')
  })
})
