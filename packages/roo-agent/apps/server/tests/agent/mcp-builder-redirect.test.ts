import { afterEach, describe, expect, it } from 'bun:test'
import { connectMcpClient } from '../../src/agent/mcp-builder'
import { createMcpFetch, isSafeMcpRedirect } from '../../src/agent/mcp-fetch'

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
    expect(isSafeMcpRedirect(from, new URL('https://host.test:9999/mcp'))).toBe(
      false,
    )
    expect(
      isSafeMcpRedirect(
        new URL('https://host.test/mcp/'),
        new URL('http://host.test/mcp'),
      ),
    ).toBe(false)
  })

  it('keeps a Request body, headers and method across a redirect', async () => {
    let received:
      | { method: string; authorization: string | null; body: string }
      | undefined
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const { pathname } = new URL(request.url)
        if (pathname === '/a')
          return new Response(null, {
            status: 307,
            headers: { location: '/b' },
          })
        received = {
          method: request.method,
          authorization: request.headers.get('authorization'),
          body: await request.text(),
        }
        return new Response('ok')
      },
    })
    cleanups.push(() => server.stop(true))
    const body = '{"jsonrpc":"2.0","id":1,"method":"ping"}'
    const response = await createMcpFetch('streamable-http')(
      new Request(`http://127.0.0.1:${server.port}/a`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer fake',
          'content-type': 'application/json',
        },
        body,
      }),
    )
    expect(response.status).toBe(200)
    expect(received).toEqual({
      method: 'POST',
      authorization: 'Bearer fake',
      body,
    })
  })
})
