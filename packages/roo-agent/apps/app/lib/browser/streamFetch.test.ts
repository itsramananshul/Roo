/**
 * streamFetch against the real listener, routes and run hub of Roo's server.
 * Only the agent is made up: a test writes its answer by hand.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  DefaultChatTransport,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import { Hono } from 'hono'
import { streamFetch } from './streamFetch'

// Not a literal: the server is not part of this package's type check.
const SERVER: string = '../../../server/src/api'
const { listen } = await import(`${SERVER}/listen`)
const { createChatRoutes } = await import(`${SERVER}/routes/chat`)
const { createStreamSocketRoute } = await import(
  `${SERVER}/routes/stream-socket`
)
const { ConversationRuns } = await import(
  `${SERVER}/services/conversation-runs`
)

const ROO = 'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica'

const realSocket = globalThis.WebSocket
let origin = ROO
/** The browser names the page itself; Bun has to be told. */
class PageSocket extends realSocket {
  constructor(url: string) {
    super(url, { headers: { Origin: origin } } as never)
  }
}

const stops: (() => void)[] = []

beforeEach(() => {
  origin = ROO
  globalThis.WebSocket = PageSocket as typeof WebSocket
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  globalThis.WebSocket = realSocket
})

/** Roo's server. `http` lists what reached it outside of a stream socket. */
function start(options: { port?: number; sockets?: boolean } = {}) {
  const runs = new ConversationRuns()
  const http: string[] = []
  const bodies: string[] = []
  const chat = createChatRoutes({
    browser: {},
    browserMcp: {},
    serverPort: 9000,
    conversationRuns: runs,
  })
  const app = new Hono()
  app.post('/chat', async (c) => {
    bodies.push(await c.req.text())
    return c.json({ error: 'No key for this provider' }, 400)
  })
  app.route('/chat', chat)
  if (options.sockets !== false) {
    app.route(
      '/stream-socket',
      createStreamSocketRoute({
        answer: async (request: Request, env: object) =>
          app.fetch(request, env),
      }),
    )
  }
  const seen = {
    fetch: (request: Request, env: object) => {
      http.push(`${request.method} ${new URL(request.url).pathname}`)
      return app.fetch(request, env)
    },
  }
  const server = listen(seen, {
    port: options.port ?? 0,
    hostname: '127.0.0.1',
  })
  const stop = () => server.stop(true)
  stops.push(stop)
  return { runs, http, bodies, stop, port: server.port as number }
}

type Server = ReturnType<typeof start>

/** A chat at work, and the hand that writes its answer. */
async function work(server: Server) {
  const conversationId = crypto.randomUUID()
  let agent!: ReadableStreamDefaultController<UIMessageChunk>
  const { runId } = await server.runs
    .start({
      conversationId,
      messages: [{ id: 'user-1', role: 'user', parts: [] }],
      createStream: () =>
        new ReadableStream<UIMessageChunk>({
          start: (controller) => {
            agent = controller
          },
        }),
    })
    .then(() => server.runs.getSnapshot(conversationId))
  agent.enqueue({ type: 'start', messageId: 'answer' })
  agent.enqueue({ type: 'text-start', id: 't' })
  const say = (delta: string) =>
    agent.enqueue({ type: 'text-delta', id: 't', delta })
  const finish = () => {
    agent.enqueue({ type: 'text-end', id: 't' })
    agent.enqueue({ type: 'finish' })
    agent.close()
  }
  return { conversationId, runId, agent, say, finish }
}

/** A panel, as useChatSession makes one. */
function panel(server: Server, conversationId: string) {
  const base = `http://127.0.0.1:${server.port}`
  const transport = new DefaultChatTransport<UIMessage>({
    api: `${base}/chat`,
    fetch: streamFetch,
    prepareReconnectToStreamRequest: () => ({
      api: `${base}/chat/${conversationId}/stream`,
    }),
  })
  const shown = { text: '', done: false, error: undefined as unknown }
  const leaving = new AbortController()
  const follow = async () => {
    const stream = await transport.reconnectToStream({
      chatId: conversationId,
      abortSignal: leaving.signal,
    })
    if (!stream) return
    const messages = readUIMessageStream<UIMessage>({
      stream,
      onError: (error) => {
        shown.error = error
      },
    })
    for await (const message of messages) {
      shown.text = message.parts
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('')
    }
    shown.done = true
  }
  return { transport, shown, follow, leave: () => leaving.abort() }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

describe('streamFetch', () => {
  it('keeps every HTTP connection free while ten chats work', async () => {
    const server = start()
    const chats = await Promise.all(
      Array.from({ length: 10 }, () => work(server)),
    )
    const panels = chats.map((chat) => panel(server, chat.conversationId))
    for (const each of panels) void each.follow()
    for (const [index, chat] of chats.entries()) chat.say(`answer ${index}`)
    await until(() =>
      panels.every((each, index) => each.shown.text === `answer ${index}`),
    )
    // Opening a socket ends as an HTTP request at once.
    expect(server.http).toEqual(Array(10).fill('GET /stream-socket'))
    for (const chat of chats) chat.finish()
    await until(() => panels.every((each) => each.shown.done))
  })

  it('leaves the run going and shows all of it once when taken up again', async () => {
    const server = start()
    const chat = await work(server)
    const first = panel(server, chat.conversationId)
    void first.follow().catch(() => {})
    chat.say('one ')
    await until(() => first.shown.text === 'one ')
    first.leave()
    chat.say('two ')
    await Bun.sleep(30)
    expect(server.runs.getSnapshot(chat.conversationId)?.status).toBe('running')
    const second = panel(server, chat.conversationId)
    void second.follow()
    await until(() => second.shown.text === 'one two ')
    chat.say('three')
    chat.finish()
    await until(() => second.shown.done)
    expect(second.shown.text).toBe('one two three')
  })

  it('shows a run that ended while nobody was connected', async () => {
    const server = start()
    const chat = await work(server)
    chat.say('done')
    chat.finish()
    await until(
      () =>
        server.runs.getSnapshot(chat.conversationId)?.status === 'completed',
    )
    const late = panel(server, chat.conversationId)
    await late.follow()
    expect(late.shown).toMatchObject({ text: 'done', done: true })
  })

  it('hands on why a run failed', async () => {
    const server = start()
    const chat = await work(server)
    chat.agent.enqueue({ type: 'error', errorText: 'Out of credits' })
    chat.agent.close()
    const late = panel(server, chat.conversationId)
    await late.follow().catch((error) => {
      late.shown.error = error
    })
    expect(String(late.shown.error)).toContain('Out of credits')
  })

  it('hands on a refused message with its text, however large it was', async () => {
    const server = start()
    const { transport } = panel(server, crypto.randomUUID())
    const text = 'ä🐼'.repeat(3_000_000)
    const message: UIMessage = {
      id: 'user-1',
      role: 'user',
      parts: [{ type: 'text', text }],
    }
    const sending = transport.sendMessages({
      trigger: 'submit-message',
      chatId: 'chat',
      messageId: undefined,
      messages: [message],
      abortSignal: undefined,
    })
    await expect(sending).rejects.toThrow('No key for this provider')
    expect(JSON.parse(server.bodies[0] ?? '').messages[0].parts[0].text).toBe(
      text,
    )
    expect(server.http).toEqual(['GET /stream-socket'])
  })

  it('reports a lost connection as fetch does, and works after a restart', async () => {
    const server = start()
    const chat = await work(server)
    const url = `http://127.0.0.1:${server.port}/chat/${chat.conversationId}/stream`
    const response = await streamFetch(url)
    expect(response.headers.get('content-type')).toContain('event-stream')
    server.stop()
    const broken = await response.text().catch((error) => error)
    expect(broken).toBeInstanceOf(TypeError)
    expect(broken.message).toBe('network error')
    await expect(streamFetch(url)).rejects.toThrow()

    const restarted = start({ port: server.port })
    const next = await work(restarted)
    const again = panel(restarted, next.conversationId)
    void again.follow()
    next.say('back')
    await until(() => again.shown.text === 'back')
  })

  it('stops at once when it is called off, before and after the answer', async () => {
    const server = start()
    const chat = await work(server)
    const url = `http://127.0.0.1:${server.port}/chat/${chat.conversationId}/stream`
    const early = new AbortController()
    const opening = streamFetch(url, { signal: early.signal })
    early.abort()
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
    const late = new AbortController()
    const response = await streamFetch(url, { signal: late.signal })
    late.abort()
    await expect(response.text()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('goes over HTTP to a server that has no stream sockets', async () => {
    const server = start({ sockets: false })
    const chat = await work(server)
    chat.finish()
    const response = await streamFetch(
      `http://127.0.0.1:${server.port}/chat/${chat.conversationId}/stream`,
    )
    expect(await response.text()).toContain('"type":"finish"')
    expect(server.http).toEqual([
      'GET /stream-socket',
      `GET /chat/${chat.conversationId}/stream`,
    ])
  })
})
