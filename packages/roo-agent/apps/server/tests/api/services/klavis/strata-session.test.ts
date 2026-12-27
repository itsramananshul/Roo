/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { KlavisClient } from '../../../../src/api/services/klavis/client'
import { KlavisStrataCache } from '../../../../src/api/services/klavis/strata-cache'
import { connectKlavisStrataSession } from '../../../../src/api/services/klavis/strata-session'
import type { KlavisSessionHandle } from '../../../../src/api/services/klavis/types'

/** A Klavis with a real MCP endpoint that can forget its sessions. */
function startKlavis() {
  const sessions = new Set<string>()
  const klavis = {
    url: '',
    opened: 0,
    carriedOut: 0,
    /** The Strata address in use; any other answers 404. */
    strata: 1,
    callStatus: 200,
    /** Keeps a tool call's answer waiting until this settles. */
    callWait: undefined as Promise<void> | undefined,
    forget: () => sessions.clear(),
    stop: () => server.stop(true),
  }
  const reply = (id: unknown, result: unknown, headers = {}) =>
    Response.json({ jsonrpc: '2.0', id, result }, { headers })
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === '/mcp-server/strata/create') {
        return Response.json({
          strataServerUrl: `${klavis.url}/mcp/${klavis.strata}`,
          strataId: `strata-${klavis.strata}`,
          addedServers: [],
        })
      }
      if (pathname !== `/mcp/${klavis.strata}`) {
        return new Response('Not found', { status: 404 })
      }
      if (request.method !== 'POST') return new Response(null, { status: 405 })
      const message = (await request.json()) as {
        id?: number
        method: string
        params: { protocolVersion?: string }
      }
      if (message.method === 'initialize') {
        const sessionId = `session-${++klavis.opened}`
        sessions.add(sessionId)
        return reply(
          message.id,
          {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'klavis', version: '1' },
          },
          { 'mcp-session-id': sessionId },
        )
      }
      if (!sessions.has(request.headers.get('mcp-session-id') ?? '')) {
        return new Response('Session not found', { status: 404 })
      }
      if (message.id === undefined) return new Response(null, { status: 202 })
      if (message.method === 'tools/list') {
        return reply(message.id, {
          tools: [{ name: 'execute_action', inputSchema: { type: 'object' } }],
        })
      }
      klavis.carriedOut++
      if (klavis.callWait) await klavis.callWait
      if (klavis.callStatus !== 200) {
        return new Response('failed', { status: klavis.callStatus })
      }
      return reply(message.id, { content: [{ type: 'text', text: 'sent' }] })
    },
  })
  klavis.url = `http://127.0.0.1:${server.port}`
  return klavis
}

let klavis: ReturnType<typeof startKlavis>
let session: KlavisSessionHandle

async function connect() {
  klavis = startKlavis()
  session = await connectKlavisStrataSession({
    client: new KlavisClient({ apiKey: null, baseUrl: klavis.url }),
    cache: new KlavisStrataCache(),
    rooId: 'roo-1',
    servers: ['Gmail'],
  })
}

const sent = { content: [{ type: 'text', text: 'sent' }] }

afterEach(async () => {
  await session.close()
  klavis.stop()
})

describe('connectKlavisStrataSession', () => {
  it('opens a new session when Klavis has ended the old one', async () => {
    await connect()
    klavis.forget()

    expect(await session.callTool('execute_action', {})).toMatchObject(sent)
    expect(await session.callTool('execute_action', {})).toMatchObject(sent)
    expect(klavis.opened).toBe(2)
    expect(klavis.carriedOut).toBe(2)
  })

  it('shares one new session between calls refused together', async () => {
    await connect()
    klavis.forget()

    const results = await Promise.all(
      [1, 2, 3].map(() => session.callTool('execute_action', {})),
    )

    expect(results).toMatchObject([sent, sent, sent])
    expect(klavis.opened).toBe(2)
    expect(klavis.carriedOut).toBe(3)
  })

  it('asks for the address again when it went with the session', async () => {
    await connect()
    klavis.forget()
    klavis.strata = 2

    expect(await session.callTool('execute_action', {})).toMatchObject(sent)
  })

  it('drops a cached address whose connection fails so the next try asks again', async () => {
    const provider = startKlavis()
    klavis = provider
    const cache = new KlavisStrataCache()
    const deps = {
      client: new KlavisClient({ apiKey: null, baseUrl: provider.url }),
      cache,
      rooId: 'roo-1',
      servers: ['Gmail'],
    }
    await cache.getOrFetch(deps.client, deps.rooId, deps.servers)
    provider.strata = 2

    await expect(connectKlavisStrataSession(deps)).rejects.toThrow()
    session = await connectKlavisStrataSession(deps)
    expect(session.tools.map((tool) => tool.name)).toContain('execute_action')
  })

  it('never repeats a call that may have been carried out', async () => {
    await connect()
    klavis.callStatus = 500

    await expect(session.callTool('execute_action', {})).rejects.toThrow()
    expect(klavis.carriedOut).toBe(1)
    expect(klavis.opened).toBe(1)
  })

  it('does not come back after it was closed', async () => {
    await connect()
    klavis.forget()

    const call = session.callTool('execute_action', {})
    await session.close()

    await expect(call).rejects.toThrow()
    await expect(session.callTool('execute_action', {})).rejects.toThrow()
    expect(klavis.carriedOut).toBe(0)
  })

  it('does not cut off a slow tool call with its own clock', async () => {
    await connect()
    let answer: () => void = () => {}
    klavis.callWait = new Promise<void>((resolve) => {
      answer = resolve
    })
    const realSetTimeout = globalThis.setTimeout
    const delays: number[] = []
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (typeof ms === 'number') delays.push(ms)
      return realSetTimeout(run, ms, ...args)
    }) as typeof setTimeout)
    try {
      const call = session.callTool('execute_action', {}).then(
        (result) => result,
        (error: unknown) => error,
      )
      await Bun.sleep(20)
      expect(klavis.carriedOut).toBe(1)
      expect(delays.filter((ms) => ms === 30_000 || ms === 60_000)).toEqual([])
      timer.mockRestore()
      answer()
      expect(await call).toMatchObject(sent)
    } finally {
      timer.mockRestore()
      answer()
    }
  })

  it('ends a waiting tool call when its signal is aborted', async () => {
    await connect()
    let answer: () => void = () => {}
    klavis.callWait = new Promise<void>((resolve) => {
      answer = resolve
    })
    const controller = new AbortController()
    try {
      const call = session.callTool('execute_action', {}, controller.signal)
      await Bun.sleep(20)
      controller.abort()
      const outcome = await Promise.race([
        call.then(
          () => 'answered',
          () => 'aborted',
        ),
        Bun.sleep(500).then(() => 'still waiting'),
      ])
      expect(outcome).toBe('aborted')
    } finally {
      answer()
    }
  })
})
