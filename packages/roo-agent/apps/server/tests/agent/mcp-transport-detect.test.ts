import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { connectMcpClient } from '../../src/agent/mcp-builder'
import { logger } from '../../src/lib/logger'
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

  it('logs only the origin of the probed address', async () => {
    const url = serve(
      () => new Response('method not allowed', { status: 405 }),
    ).replace(
      '/mcp',
      '/mcp-secret/s/FAKE-PATH-TOKEN/mcp?api_key=FAKE-QUERY-TOKEN',
    )
    const debug = spyOn(logger, 'debug').mockImplementation(() => {})
    try {
      expect(await detectMcpTransport(url)).toBe('sse')
      const logged = JSON.stringify(debug.mock.calls)
      expect(logged).toContain(new URL(url).origin)
      expect(logged).not.toContain('FAKE-PATH-TOKEN')
      expect(logged).not.toContain('FAKE-QUERY-TOKEN')
    } finally {
      debug.mockRestore()
    }
  })

  it('does not take the server’s only session during the probe', async () => {
    let initialized = false
    const url = serve(async (request) => {
      if (request.method !== 'POST') return new Response(null, { status: 405 })
      const message = (await request.json()) as { id?: number; method: string }
      if (message.method === 'ping') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: {
              code: -32000,
              message: 'Bad Request: Server not initialized',
            },
          },
          { status: 400 },
        )
      }
      if (message.method === 'initialize') {
        if (initialized) {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: -32600,
                message: 'Invalid Request: Server already initialized',
              },
            },
            { status: 400 },
          )
        }
        initialized = true
        return Response.json(
          {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'single', version: '1' },
            },
          },
          { headers: { 'mcp-session-id': 's1' } },
        )
      }
      if (message.id === undefined) return new Response(null, { status: 202 })
      if (message.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [{ name: 'only_tool', inputSchema: { type: 'object' } }],
          },
        })
      }
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Not found' },
      })
    })
    const transport = await detectMcpTransport(url)
    expect(transport).toBe('streamable-http')
    const connected = await connectMcpClient({
      name: 'single',
      url,
      transport,
    })
    expect(connected).not.toBeNull()
    expect(Object.keys(connected?.tools ?? {})).toEqual(['only_tool'])
    await connected?.client.close()
  })
})
