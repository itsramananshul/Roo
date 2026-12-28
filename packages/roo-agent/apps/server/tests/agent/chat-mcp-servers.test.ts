/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * An open chat and its MCP servers: a real ChatService, SessionStore and
 * AiSdkAgent, talking to small local MCP servers and a scripted model server.
 * It lives in the agent group for the reason given in chat-model-steer.test.ts.
 */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { UIMessage } from 'ai'
import * as aiModule from 'ai'
import * as aiSdkAgentModule from '../../src/agent/ai-sdk-agent'
import { SessionStore } from '../../src/agent/session-store'
import { ChatService } from '../../src/api/services/chat-service'
import { ConversationRuns } from '../../src/api/services/conversation-runs'
import { appCallTiming } from '../../src/lib/slow-app-calls'

const isolated =
  typeof aiSdkAgentModule.createAgentPrepareStep === 'function' &&
  !('mock' in aiModule.createAgentUIStream)

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function serve(
  fetch: (request: Request) => Response | Promise<Response>,
  port = 0,
) {
  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch,
  })
  cleanups.push(() => server.stop(true))
  return server
}

/** A streamable HTTP MCP server with the given tools. */
function mcpServer(
  tools: string[],
  onCall: (name: string, args: Record<string, unknown>) => void = () => {},
) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const { id, method, params } = (await request.json()) as {
      id?: number
      method: string
      params: { name: string; arguments: Record<string, unknown> }
    }
    if (id === undefined) return new Response(null, { status: 202 })
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') {
      return reply({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'test', version: '1' },
      })
    }
    if (method === 'tools/list') {
      return reply({
        tools: tools.map((name) => ({
          name,
          inputSchema: { type: 'object', properties: {} },
        })),
      })
    }
    if (method === 'tools/call') {
      onCall(params.name, params.arguments)
      return reply({
        content: [
          { type: 'text', text: 'done' },
          { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        ],
      })
    }
    return Response.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found' },
    })
  }
}

interface ModelRequest {
  tools: { type: string; name?: string }[]
  input: unknown[]
}

/** Answers "ok", or runs the step a message asks for before that. */
function modelServer(bodies: ModelRequest[]) {
  let count = 0
  return async (request: Request): Promise<Response> => {
    const body = (await request.json()) as ModelRequest
    bodies.push(body)
    const id = `r${++count}`
    const last = JSON.stringify(body.input.at(-1))
    const call = last.match(/CALL ([\w-]+)/)?.[1]
    const item = call
      ? {
          type: 'function_call',
          id: `fc_${id}`,
          call_id: `call_${id}`,
          name: call,
          arguments: '{}',
          status: 'completed',
        }
      : last.includes('READ PAGE')
        ? {
            type: 'function_call',
            id: `fc_${id}`,
            call_id: `call_${id}`,
            name: 'read',
            arguments: '{"page":77}',
            status: 'completed',
          }
        : last.includes('LOOK')
          ? {
              type: 'computer_call',
              id: `cu_${id}`,
              call_id: `call_${id}`,
              status: 'completed',
              actions: [{ type: 'screenshot' }],
              pending_safety_checks: [],
            }
          : {
              type: 'message',
              id: `msg_${id}`,
              role: 'assistant',
              content: [{ type: 'output_text', text: 'ok', annotations: [] }],
            }
    const events: Record<string, unknown>[] = [
      { type: 'response.created', response: { id, created_at: 1, model: 'm' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, ...(item.type === 'message' && { content: [] }) },
      },
      ...(item.type === 'message'
        ? [
            {
              type: 'response.output_text.delta',
              item_id: item.id,
              output_index: 0,
              content_index: 0,
              delta: 'ok',
            },
          ]
        : []),
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.completed',
        response: { id, usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ]
    return new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }
}

/** One chat whose user has tab 5 open and these custom MCP servers set up. */
function openChat(urls: string[] = [], earlier: UIMessage[] = []) {
  let messages = earlier
  const bodies: ModelRequest[] = []
  const model = serve(modelServer(bodies))
  const browserCalls: { name: string; args: Record<string, unknown> }[] = []
  const browserTools = serve(
    mcpServer(['read', 'computer'], (name, args) => {
      browserCalls.push({ name, args })
    }),
  )
  const create = spyOn(aiSdkAgentModule.AiSdkAgent, 'create')
  cleanups.push(() => create.mockRestore())

  const conversationId = crypto.randomUUID()
  const sessions = new SessionStore()
  cleanups.push(() => sessions.delete(conversationId))
  const service = new ChatService({
    sessionStore: sessions,
    conversationStore: {
      get: async () =>
        messages.length > 0 ? { targetType: 'browseros', messages } : null,
      getAccessMode: async () => undefined,
      save: async (input: { messages: UIMessage[] }) => {
        messages = structuredClone(input.messages)
      },
    } as never,
    runStates: {
      get: async () => undefined,
      begin: async () => {},
      updateProgress: async () => {},
      finish: async () => {},
      delete: async () => {},
    } as never,
    browser: {
      resolveTabIds: mock(
        async (ids: number[]) => new Map(ids.map((id) => [id, id])),
      ),
      listPages: mock(async () => []),
    } as never,
    browserMcp: {
      createLease: mock(() => ({
        token: 'lease',
        updateBrowserContext: () => {},
        revoke: () => {},
      })),
    } as never,
    serverPort: browserTools.port as number,
    conversationRuns: new ConversationRuns(),
    memory: {
      retrieve: mock(async () => undefined),
      learn: mock(async () => {}),
    } as never,
  })
  return {
    browserCalls,
    saved: () => messages,
    builds: () => create.mock.calls.length,
    /** Sends a message; returns its duration and what the model was sent. */
    send: async (message: string, change: Record<string, unknown> = {}) => {
      const started = performance.now()
      const response = await service.processMessage(
        {
          target: { type: 'browseros', providerId: 'p' },
          conversationId,
          message,
          provider: 'openai',
          model: 'gpt-5.6',
          apiKey: 'fake',
          baseUrl: `http://127.0.0.1:${model.port}`,
          contextWindowSize: 200_000,
          persist: true,
          memoryEnabled: false,
          mode: 'agent',
          accessMode: 'full',
          isScheduledTask: false,
          browserContext: {
            activeTab: { id: 5, url: 'https://example.com', title: 'Mine' },
            customMcpServers: urls.map((url, i) => ({ name: `s${i}`, url })),
          },
          ...change,
        } as never,
        new AbortController().signal,
      )
      const reply = await response.text()
      expect(reply).not.toContain('errorText')
      const body = bodies.at(-1) as ModelRequest
      return {
        ms: performance.now() - started,
        tools: body.tools.map((tool) => tool.name ?? tool.type),
        prompt: JSON.stringify(body.input.at(-1)),
        body: JSON.stringify(body),
        reply,
      }
    },
  }
}

const userOnTab = (id: number) => ({
  browserContext: { activeTab: { id, url: 'https://example.org' } },
})

describe.skipIf(!isolated)('rebuilding an open chat', () => {
  it('keeps the page the agent was working on', async () => {
    const chat = openChat()
    await chat.send('READ PAGE')
    expect(chat.browserCalls).toEqual([{ name: 'read', args: { page: 77 } }])

    await chat.send('LOOK', { accessMode: 'auto' })

    expect(chat.builds()).toBe(2)
    expect(chat.browserCalls.at(-1)).toEqual({
      name: 'computer',
      args: { page: 77, action: 'screenshot' },
    })
  })

  it('keeps that page when it is rebuilt again before the page is used', async () => {
    const chat = openChat()
    await chat.send('READ PAGE')
    await chat.send('hello', { ...userOnTab(9), accessMode: 'auto' })
    // A stricter mode, because a message never loosens it again.
    await chat.send('LOOK', { ...userOnTab(9), accessMode: 'manual' })

    expect(chat.builds()).toBe(3)
    expect(chat.browserCalls.at(-1)?.args.page).toBe(77)
  })

  it('keeps a page used only through the computer tool', async () => {
    const chat = openChat()
    await chat.send('LOOK')
    expect(chat.browserCalls.at(-1)?.args.page).toBe(5)

    await chat.send('LOOK', { ...userOnTab(9), accessMode: 'auto' })

    expect(chat.builds()).toBe(2)
    expect(chat.browserCalls.at(-1)?.args.page).toBe(5)
  })

  it("starts on the user's current tab when no page was used yet", async () => {
    const chat = openChat()
    await chat.send('hello')
    await chat.send('LOOK', { ...userOnTab(9), accessMode: 'auto' })

    expect(chat.builds()).toBe(2)
    expect(chat.browserCalls.at(-1)?.args.page).toBe(9)
  })

  it('stops sending an earlier picture to a model that cannot see it', async () => {
    const chat = openChat()
    const picture = Buffer.from('a picture').toString('base64')
    const attachments = [
      { name: 'cat.png', mediaType: 'image/png', data: picture },
    ]
    const first = await chat.send('what is this?', { attachments })
    expect(first.body).toContain(picture)

    const text = { model: 'gpt-5', supportsImages: false }
    expect((await chat.send('and now?', text)).body).not.toContain(picture)
    expect((await chat.send('and again?')).body).toContain(picture)
  })

  it('still has an attached document on later messages', async () => {
    const chat = openChat()
    const clause = 'CLAUSE 7: the rent is 950'
    const attachments = [
      {
        name: 'contract.txt',
        mediaType: 'text/plain',
        data: Buffer.from(clause).toString('base64'),
      },
    ]
    const first = await chat.send('read this', { attachments })
    expect(first.body.split(clause)).toHaveLength(2)

    const second = await chat.send('and what is clause 7?')
    expect(second.body.split(clause)).toHaveLength(2)
    expect(second.body).toContain('contract.txt')
    expect(second.prompt).not.toContain(clause)

    // The saved chat brings it back after a restart; it shows what was typed.
    const saved = chat.saved()
    expect(JSON.stringify(saved[0]?.parts)).not.toContain(clause)
    const reopened = openChat([], saved)
    const third = await reopened.send('and clause 8?')
    expect(third.body.split(clause)).toHaveLength(2)
  })
})

/** A port nothing listens on, for a server that starts later. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const { port } = probe
  await probe.stop(true)
  return port as number
}

describe.skipIf(!isolated)('a custom MCP server missing from a chat', () => {
  it('says in the chat once that the custom app was left out', async () => {
    const port = await freePort()
    const url = `http://127.0.0.1:${port}/mcp`
    const chat = openChat([url])
    const first = await chat.send('one')
    expect(first.reply).toContain('could not connect')
    // An address can hold a key.
    expect(first.reply).not.toContain(url)
    const second = await chat.send('two')
    expect(second.reply).not.toContain('could not connect')
  })

  it('is used from the first message after it starts', async () => {
    const port = await freePort()
    const url = `http://127.0.0.1:${port}/mcp`
    const chat = openChat([url])
    expect((await chat.send('one')).tools).not.toContain('find_note')
    await chat.send('two')
    await chat.send('three')
    expect(chat.builds()).toBe(1)

    serve(mcpServer(['find_note']), port)
    const after = await chat.send('four')
    expect(after.tools).toContain('find_note')
    expect(after.prompt).toContain(
      `The following app integrations were connected: ${url}.`,
    )
    expect(chat.builds()).toBe(2)

    const later = await chat.send('five')
    expect(later.tools).toContain('find_note')
    expect(later.prompt).not.toContain('app integrations')
    expect(chat.builds()).toBe(2)
  })

  it('is used once its address stops answering with an error page', async () => {
    let online = false
    const answer = mcpServer(['find_note'])
    const server = serve((request) =>
      online ? answer(request) : new Response('offline', { status: 404 }),
    )
    const chat = openChat([`http://127.0.0.1:${server.port}/mcp`])
    await chat.send('one')
    await chat.send('two')
    expect(chat.builds()).toBe(1)

    online = true
    expect((await chat.send('three')).tools).toContain('find_note')
  })

  it('does not rebuild the chat while it asks for a sign-in', async () => {
    const server = serve(() => new Response(null, { status: 401 }))
    const chat = openChat([`http://127.0.0.1:${server.port}/mcp`])
    for (const message of ['one', 'two', 'three', 'four']) {
      expect((await chat.send(message)).ms).toBeLessThan(1_000)
    }
    expect(chat.builds()).toBe(1)
  })

  it('holds up at most one message when it accepts but never answers', async () => {
    let hanging = false
    let posts = 0
    const server = serve((request) => {
      if (!hanging) return new Response(null, { status: 401 })
      if (request.method !== 'POST') return new Response('hello')
      posts++
      return new Promise<Response>(() => {})
    })
    const port = await freePort()
    const chat = openChat([
      `http://127.0.0.1:${server.port}/mcp`,
      `http://127.0.0.1:${port}/mcp`,
    ])
    await chat.send('one')
    hanging = true
    expect((await chat.send('two')).ms).toBeLessThan(2_000)
    for (const message of ['three', 'four', 'five']) {
      expect((await chat.send(message)).ms).toBeLessThan(500)
    }
    expect(chat.builds()).toBe(1)
    // One check at a time, however many messages are sent.
    expect(posts).toBe(1)

    // Another server coming back does not wait for this one again.
    serve(mcpServer(['find_note']), port)
    const back = await chat.send('six')
    expect(back.tools).toContain('find_note')
    expect(back.ms).toBeLessThan(1_000)
    await chat.send('seven')
    expect(chat.builds()).toBe(2)
  })
})

describe.skipIf(!isolated)('a custom MCP server that stops working', () => {
  it('reports back on a call without an answer, and does not repeat it', async () => {
    const { checkInMs } = appCallTiming
    appCallTiming.checkInMs = 50
    cleanups.push(() => {
      appCallTiming.checkInMs = checkInMs
    })
    let calls = 0
    let answerNow = () => {}
    const isAsked = new Promise<void>((resolve) => {
      answerNow = resolve
    })
    const answer = mcpServer(['send_note'], () => {
      calls++
    })
    const server = serve(async (request) => {
      const isCall = (await request.clone().text()).includes('tools/call')
      const response = await answer(request)
      if (isCall) await isAsked
      return response
    })
    const chat = openChat([`http://127.0.0.1:${server.port}/mcp`])
    expect((await chat.send('CALL send_note')).prompt).toContain(
      'No answer from the app yet',
    )
    answerNow()
    expect((await chat.send('CALL send_note')).prompt).toContain('done')
    expect(calls).toBe(1)
  }, 15_000)

  it('does not hold up a chat that closes its connection', async () => {
    let asleep = false
    const answer = mcpServer(['find_note'])
    const server = serve(async (request) => {
      if (request.method === 'DELETE') return new Promise<Response>(() => {})
      if (asleep) return new Response('offline', { status: 503 })
      const response = await answer(request)
      response.headers.set('mcp-session-id', 'abc')
      return response
    })
    const chat = openChat([`http://127.0.0.1:${server.port}/mcp`])
    expect((await chat.send('one')).tools).toContain('find_note')

    asleep = true
    const after = await chat.send('two', { accessMode: 'auto' })
    expect(chat.builds()).toBe(2)
    expect(after.tools).not.toContain('find_note')
  }, 15_000)
})

describe.skipIf(!isolated)(
  'a custom MCP server that restarted with a new session',
  () => {
    it('starts a new session and keeps its tools working in an open chat', async () => {
      const port = await freePort()
      const url = `http://127.0.0.1:${port}/mcp`
      const calls: string[] = []
      let sessions = new Set<string>()
      const handler = async (request: Request): Promise<Response> => {
        if (request.method !== 'POST')
          return new Response(null, { status: 405 })
        const body = (await request.json()) as {
          id?: number
          method: string
          params?: { name?: string }
        }
        const sessionId = request.headers.get('mcp-session-id')
        if (body.method !== 'initialize') {
          if (!sessionId)
            return new Response('No valid session ID provided', {
              status: 400,
            })
          if (!sessions.has(sessionId))
            return new Response('Session not found', { status: 404 })
        }
        if (body.id === undefined) return new Response(null, { status: 202 })
        const reply = (result: unknown) =>
          Response.json({ jsonrpc: '2.0', id: body.id, result })
        if (body.method === 'initialize') {
          const id = crypto.randomUUID()
          sessions.add(id)
          const response = reply({
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'test', version: '1' },
          })
          response.headers.set('mcp-session-id', id)
          return response
        }
        if (body.method === 'tools/list')
          return reply({
            tools: [{ name: 'search', inputSchema: { type: 'object' } }],
          })
        if (body.method === 'tools/call') {
          calls.push(body.params?.name ?? '')
          return reply({ content: [{ type: 'text', text: 'done' }] })
        }
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: 'Method not found' },
        })
      }
      let server = serve(handler, port)
      const chat = openChat([url])
      const { tools } = await chat.send('hello')
      expect(tools).toContain('search')
      await chat.send('CALL search')
      expect(calls).toHaveLength(1)

      await server.stop(true)
      sessions = new Set()
      server = serve(handler, port)
      for (const message of ['CALL search', 'CALL search', 'CALL search']) {
        await chat.send(message)
      }
      expect(calls).toHaveLength(4)
    }, 15_000)
  },
)

describe.skipIf(!isolated)('a custom MCP server whose tools change', () => {
  it('uses the new tool list on the next message of the open chat', async () => {
    const port = await freePort()
    const url = `http://127.0.0.1:${port}/mcp`
    let server = serve(mcpServer(['old_tool']), port)
    const chat = openChat([url])
    const first = await chat.send('hello')
    expect(first.tools).toContain('old_tool')

    await server.stop(true)
    server = serve(mcpServer(['new_tool']), port)
    const second = await chat.send('hello again')
    expect(second.tools).toContain('new_tool')
    expect(second.tools).not.toContain('old_tool')
    expect(chat.builds()).toBe(2)

    const later = await chat.send('still there')
    expect(later.tools).toContain('new_tool')
    expect(chat.builds()).toBe(2)
  })
})

describe.skipIf(!isolated)('custom MCP tools with clashing names', () => {
  it('offers both apps tools under their app names and calls the right app', async () => {
    const callsA: string[] = []
    const callsB: string[] = []
    const serverA = serve(
      mcpServer(['search', 'a_only'], (name) => callsA.push(name)),
    )
    const serverB = serve(
      mcpServer(['search', 'b_only'], (name) => callsB.push(name)),
    )
    const chat = openChat([
      `http://127.0.0.1:${serverA.port}/mcp`,
      `http://127.0.0.1:${serverB.port}/mcp`,
    ])
    const { tools } = await chat.send('hello')
    expect(tools).toContain('s0_search')
    expect(tools).toContain('s1_search')
    expect(tools).toContain('a_only')
    expect(tools).toContain('b_only')
    await chat.send('CALL s0_search')
    await chat.send('CALL s1_search')
    expect(callsA).toEqual(['search'])
    expect(callsB).toEqual(['search'])
  })

  it('keeps a custom tool that shares a name with a built-in tool', async () => {
    const calls: string[] = []
    const server = serve(
      mcpServer(['read', 'find_note'], (name) => calls.push(name)),
    )
    const chat = openChat([`http://127.0.0.1:${server.port}/mcp`])
    const { tools } = await chat.send('hello')
    expect(tools).toContain('read')
    expect(tools).toContain('s0_read')
    await chat.send('CALL s0_read')
    expect(calls).toEqual(['read'])
  })
})

describe.skipIf(!isolated)(
  'a custom MCP tool with a name models refuse',
  () => {
    it('is offered under a safe name and called by its real one', async () => {
      const long = `find/${'x'.repeat(100)}`
      const names = [
        'files.read',
        'files_read',
        'filesystem.read',
        'plain',
        long,
      ]
      const called: string[] = []
      const server = serve(mcpServer(names, (name) => called.push(name)))
      const chat = openChat([`http://127.0.0.1:${server.port}/mcp`])

      const { tools } = await chat.send('hello')
      for (const name of tools) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
      expect(new Set(tools).size).toBe(tools.length)
      expect(tools).toContain('plain')

      const offered = tools.filter((name) => /^(files|find)_|^plain/.test(name))
      const renamed = tools.filter((name) =>
        /^filesystem_read_\w{8}$/.test(name),
      )
      expect(renamed).toHaveLength(1)
      for (const name of [...offered, ...renamed])
        await chat.send(`CALL ${name}`)
      expect(called.toSorted()).toEqual(names.toSorted())
    })
  },
)
