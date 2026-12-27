import { afterEach, describe, expect, it } from 'bun:test'
import { connectMcpClient } from '../../src/agent/mcp-builder'
import { isSafeMcpRedirect } from '../../src/agent/mcp-fetch'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function answer(request: Request, path: string): Promise<Response> | Response {
  if (request.method !== 'POST') return new Response(null, { status: 405 })
  return request.json().then((message) => {
    const { id, method } = message as { id?: number; method: string }
    if (id === undefined) return new Response(null, { status: 202 })
    if (method === 'initialize')
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'test', version: '1' },
        },
      })
    if (method === 'tools/list')
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [{ name: path, inputSchema: { type: 'object' } }],
        },
      })
    return Response.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Not found' },
    })
  })
}

describe('a custom app whose address redirects', () => {
  it.each([307, 308])(
    'follows a same-host redirect answered with %d',
    async (status) => {
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: (request) => {
          const { pathname } = new URL(request.url)
          if (pathname === '/mcp/')
            return new Response(null, {
              status,
              headers: { location: '/mcp' },
            })
          return answer(request, 'note')
        },
      })
      cleanups.push(() => server.stop(true))
      const connected = await connectMcpClient({
        name: 'redirected',
        url: `http://127.0.0.1:${server.port}/mcp/`,
        transport: 'streamable-http',
      })
      expect(connected).not.toBeNull()
      cleanups.push(() => connected?.client.close())
      expect(Object.keys(connected?.tools ?? {})).toEqual(['note'])
    },
  )

  it('allows only same-host or http to https transitions', () => {
    const from = new URL('http://host.test/mcp/')
    expect(isSafeMcpRedirect(from, new URL('http://host.test/mcp'))).toBe(true)
    expect(isSafeMcpRedirect(from, new URL('https://host.test/mcp'))).toBe(true)
    expect(isSafeMcpRedirect(from, new URL('http://other.test/mcp'))).toBe(
      false,
    )
    expect(
      isSafeMcpRedirect(
        new URL('https://host.test/mcp/'),
        new URL('http://host.test/mcp'),
      ),
    ).toBe(false)
  })
})
