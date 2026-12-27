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

  // What servers without a session may say to a ping, and the 0.0.202 result.
  const initialized = () =>
    Response.json({ jsonrpc: '2.0', id: 0, result: { capabilities: {} } })
  const refusals: Array<[string, () => Response]> = [
    ...[202, 204, 400, 403, 404, 405, 406, 409, 415, 422].map(
      (status): [string, () => Response] => [
        `${status}`,
        () => new Response(null, { status }),
      ],
    ),
    ['200 without a type', () => new Response('')],
  ]
  for (const [name, refuse] of refusals) {
    it(`finds streamable HTTP behind a ping answered with ${name}`, async () => {
      const url = serve(async (request) => {
        const { method } = (await request.json()) as { method: string }
        return method === 'initialize' ? initialized() : refuse()
      })
      expect(await detectMcpTransport(url)).toBe('streamable-http')
    })
  }

  for (const status of [400, 403, 404, 405, 406, 415]) {
    it(`uses SSE when every POST is refused with ${status}`, async () => {
      const url = serve(() => new Response('refused', { status }))
      expect(await detectMcpTransport(url)).toBe('sse')
    })
  }

  it('keeps the tools of a server that wants initialize first', async () => {
    const url = serve(async (request) => {
      if (request.method !== 'POST') return new Response(null, { status: 401 })
      const message = (await request.json()) as { id?: number; method: string }
      if (
        message.method !== 'initialize' &&
        !request.headers.get('mcp-session-id')
      ) {
        return new Response('Unexpected message, expect initialize request', {
          status: 422,
        })
      }
      if (message.id === undefined) return new Response(null, { status: 202 })
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'rust', version: '1' },
            }
          : { tools: [{ name: 'add_note', inputSchema: { type: 'object' } }] }
      return Response.json(
        { jsonrpc: '2.0', id: message.id, result },
        { headers: { 'mcp-session-id': 's1' } },
      )
    })
    const transport = await detectMcpTransport(url)
    const connected = await connectMcpClient({ name: 'rust', url, transport })
    expect(Object.keys(connected?.tools ?? {})).toEqual(['add_note'])
    await connected?.client.close()
  })

  it('ends a session it had to open to find out', async () => {
    const open = new Set<string>()
    const url = serve(async (request) => {
      if (request.method === 'DELETE') {
        open.delete(request.headers.get('mcp-session-id') ?? '')
        return new Response(null, { status: 204 })
      }
      const { method } = (await request.json()) as { method: string }
      if (method !== 'initialize') return new Response(null, { status: 404 })
      if (open.size > 0) return new Response(null, { status: 409 })
      const id = crypto.randomUUID()
      open.add(id)
      return Response.json(
        { jsonrpc: '2.0', id: 0, result: {} },
        { headers: { 'mcp-session-id': id } },
      )
    })
    expect(await detectMcpTransport(url)).toBe('streamable-http')
    expect(open.size).toBe(0)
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
