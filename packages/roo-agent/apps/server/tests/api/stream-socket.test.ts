import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { listen } from '../../src/api/listen'
import { requireLoopbackPeer } from '../../src/api/middleware/require-loopback-peer'
import { createStreamSocketRoute } from '../../src/api/routes/stream-socket'
import type { Env } from '../../src/api/types'
import {
  MAC_EXTENSION_ORIGIN,
  NATIVE_EXTENSION_ORIGIN,
} from '../../src/api/utils/cors'
import { isTrustedAppRequest } from '../../src/api/utils/request-auth'

const MB = 1024 * 1024
const servers: Array<{ stop(force?: boolean): unknown }> = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

function start() {
  const state = { ended: false, asked: [] as string[], sentBytes: 0 }
  const app = new Hono<Env>()
  app.use('/*', requireLoopbackPeer())
  app.use('/*', async (c, next) => {
    state.asked.push(`${c.req.method} ${c.req.path}`)
    await next()
  })
  app.route(
    '/stream-socket',
    createStreamSocketRoute({
      answer: async (request, env) => app.fetch(request, env),
    }),
  )
  app.post('/chat', async (c) =>
    c.json({
      trusted: isTrustedAppRequest(c),
      origin: c.req.header('origin'),
      type: c.req.header('content-type'),
      body: await c.req.text(),
    }),
  )
  app.get('/ask-user/events', (c) => {
    c.req.raw.signal.addEventListener('abort', () => {
      state.ended = true
    })
    return new Response(new ReadableStream())
  })
  // 64 MB, each piece of it made only once there is room for it.
  app.get('/chat/big/stream', () => {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (state.sentBytes === 64 * MB) return controller.close()
            controller.enqueue(new Uint8Array(MB).fill(state.sentBytes / MB))
            state.sentBytes += MB
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  app.get('/chat/broken/stream', () => {
    return new Response(
      new ReadableStream({
        pull: (controller) => controller.error(new Error('agent is gone')),
      }),
    )
  })
  const server = listen(app, { port: 0, hostname: '127.0.0.1' })
  servers.push(server)
  return { state, port: server.port }
}

/** Sends frames over one socket and collects what comes back. */
async function talk(
  port: number | undefined,
  frames: (string | Uint8Array)[],
  headers: Record<string, string> = { Origin: MAC_EXTENSION_ORIGIN },
) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/stream-socket`, {
    headers,
  } as never)
  socket.binaryType = 'arraybuffer'
  let head: unknown
  const body: Uint8Array[] = []
  socket.onopen = () => {
    for (const frame of frames) socket.send(frame)
  }
  socket.onmessage = ({ data }) => {
    if (typeof data === 'string') head = JSON.parse(data)
    else body.push(new Uint8Array(data))
  }
  const code = await new Promise<number>((resolve) => {
    socket.onclose = (event) => resolve(event.code)
  })
  return { code, head, body: Buffer.concat(body) }
}

const ask = (method: string, path: string, bodyBytes = 0) =>
  JSON.stringify({
    method,
    path,
    bodyBytes,
    contentType: 'application/json',
  })

describe('stream socket', () => {
  it('answers a request as the page that opened the socket', async () => {
    const { port } = start()
    for (const origin of [MAC_EXTENSION_ORIGIN, NATIVE_EXTENSION_ORIGIN]) {
      const part = new TextEncoder().encode('{"a":')
      const rest = new TextEncoder().encode('1}')
      const { code, body } = await talk(
        port,
        [ask('POST', '/chat', 7), part, rest],
        { Origin: origin },
      )
      expect(code).toBe(1000)
      expect(JSON.parse(body.toString())).toEqual({
        trusted: true,
        origin,
        type: 'application/json',
        body: '{"a":1}',
      })
    }
  })

  it('opens for nobody but Roo itself', async () => {
    const { port, state } = start()
    const others = [
      {},
      { Origin: 'https://example.com' },
      { Origin: 'http://127.0.0.1:3000' },
      { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { Origin: MAC_EXTENSION_ORIGIN, Host: 'rebound.example.com' },
    ]
    for (const headers of others) {
      const { code, head } = await talk(port, [ask('POST', '/chat')], headers)
      expect(code).not.toBe(1000)
      expect(head).toBeUndefined()
    }
    expect(state.asked).not.toContain('POST /chat')
  })

  it('serves only the answers that stay open', async () => {
    const { port, state } = start()
    const refused = [
      ask('POST', '/mcp'),
      ask('GET', '/chat'),
      ask('GET', '//example.com/chat/panels/x'),
      ask('GET', '/chat/../secrets'),
      ask('GET', '/chat/a/state'),
      'nonsense',
    ]
    for (const frame of refused) {
      expect(await talk(port, [frame])).toMatchObject({
        code: 1008,
        head: undefined,
      })
    }
    expect(new Set(state.asked)).toEqual(new Set(['GET /stream-socket']))
  })

  it('refuses a body that is too large or longer than announced', async () => {
    const { port } = start()
    expect(await talk(port, [ask('POST', '/chat', 129 * MB)])).toMatchObject({
      code: 1000,
      head: { status: 413 },
    })
    const long = [ask('POST', '/chat', 1), new Uint8Array(2)]
    expect((await talk(port, long)).code).toBe(1008)
  })

  it('sends all of a large answer in order', async () => {
    const { port } = start()
    const { code, body } = await talk(port, [ask('GET', '/chat/big/stream')])
    expect(code).toBe(1000)
    expect(body.byteLength).toBe(64 * MB)
    for (let at = 0; at < 64; at++) expect(body[at * MB]).toBe(at)
  })

  it('tells a broken answer from a whole one', async () => {
    const { port } = start()
    const { code } = await talk(port, [ask('GET', '/chat/broken/stream')])
    expect(code).toBe(1011)
  })

  it('ends the request when the page goes away', async () => {
    const { port, state } = start()
    const socket = new WebSocket(`ws://127.0.0.1:${port}/stream-socket`, {
      headers: { Origin: MAC_EXTENSION_ORIGIN },
    } as never)
    socket.onopen = () => socket.send(ask('GET', '/ask-user/events'))
    await new Promise((resolve) => {
      socket.onmessage = resolve
    })
    socket.close()
    for (let i = 0; i < 100 && !state.ended; i++) await Bun.sleep(10)
    expect(state.ended).toBe(true)
  })
})
