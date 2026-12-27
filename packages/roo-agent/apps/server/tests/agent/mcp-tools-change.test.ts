import { afterEach, describe, expect, it } from 'bun:test'
import {
  createMcpClients,
  type McpServerSpec,
} from '../../src/agent/mcp-builder'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch })
  cleanups.push(() => server.stop(true))
  return `http://127.0.0.1:${server.port}/mcp`
}

function spec(url: string): McpServerSpec {
  return {
    name: 'custom-test',
    url,
    transport: 'streamable-http',
    required: false,
  }
}

/** A small MCP server whose tools/list answer is decided by `onList`. */
function mcpServer(
  onList: (
    call: number,
  ) => { tools?: string[]; error?: string } | Promise<Response>,
) {
  let calls = 0
  return serve(async (request) => {
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const message = (await request.json()) as { id?: number; method: string }
    if (message.id === undefined) return new Response(null, { status: 202 })
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: '2.0', id: message.id, result })
    if (message.method === 'initialize') {
      return reply({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'test', version: '1' },
      })
    }
    if (message.method === 'tools/list') {
      calls++
      const answer = onList(calls)
      if (answer instanceof Promise) return await answer
      if (answer.error) {
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: answer.error },
        })
      }
      return reply({
        tools: (answer.tools ?? []).map((name) => ({
          name,
          inputSchema: { type: 'object', properties: {} },
        })),
      })
    }
    return Response.json({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'Not found' },
    })
  })
}

describe('custom MCP tool change detection', () => {
  it('notices tools added to a server that started with none', async () => {
    let tools: string[] = []
    const url = mcpServer(() => ({ tools }))
    const bundle = await createMcpClients([spec(url)])
    expect(bundle.tools).toEqual({})
    expect(bundle.customToolsChanged).toBeDefined()
    expect(await bundle.customToolsChanged?.()).toBe(false)
    tools = ['new_tool']
    expect(await bundle.customToolsChanged?.()).toBe(true)
  })

  it('retries a failed baseline read on the next check', async () => {
    let tools = ['old_tool']
    const answers = ['old_tool', 'FAIL', 'middle_tool', 'newest_tool']
    const url = mcpServer((call) => {
      const answer = answers[Math.min(call - 1, answers.length - 1)]
      if (answer === 'FAIL') return { error: 'temporary failure' }
      return { tools: answer === 'old_tool' ? tools : [answer] }
    })
    const bundle = await createMcpClients([spec(url)])
    expect(Object.keys(bundle.tools)).toEqual(['old_tool'])
    // The first check records the baseline that the failed build read missed.
    expect(await bundle.customToolsChanged?.()).toBe(false)
    tools = ['newest_tool']
    expect(await bundle.customToolsChanged?.()).toBe(true)
  })

  it('bounds a session-expired reconnect to the check timeout', async () => {
    let initializations = 0
    let lists = 0
    const url = serve(async (request) => {
      if (request.method !== 'POST') return new Response(null, { status: 405 })
      const message = (await request.json()) as { id?: number; method: string }
      if (message.id === undefined) return new Response(null, { status: 202 })
      if (message.method === 'initialize') {
        initializations++
        if (initializations > 1) await Bun.sleep(1_500)
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'test', version: '1' },
          },
        })
      }
      if (message.method === 'tools/list') {
        lists++
        if (lists > 2) {
          return Response.json({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'MCP session expired' },
          })
        }
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [
              {
                name: 'old_tool',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          },
        })
      }
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Not found' },
      })
    })
    const bundle = await createMcpClients([spec(url)])
    const started = performance.now()
    const changed = await bundle.customToolsChanged?.()
    expect(changed).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_400)
  }, 10_000)
})
