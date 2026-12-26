/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { connectMcpClient } from '../../src/agent/mcp-builder'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

type Ending = 'answers' | 'closes' | 'breaks off' | 'stops'
interface Message {
  id?: number
  method: string
}

const event = (message: unknown, name = 'message') =>
  new TextEncoder().encode(
    `event: ${name}\ndata: ${typeof message === 'string' ? message : JSON.stringify(message)}\n\n`,
  )

function answer({ id, method }: Message): unknown {
  const results: Record<string, unknown> = {
    initialize: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'test', version: '1' },
    },
    'tools/list': {
      tools: [{ name: 'note', inputSchema: { type: 'object' } }],
    },
    'tools/call': { content: [{ type: 'text', text: 'done' }] },
  }
  return results[method]
    ? { jsonrpc: '2.0', id, result: results[method] }
    : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Not found' } }
}

/** An app whose tool call ends the given way. */
function app(ending: Ending) {
  type Stream = ReadableStreamDefaultController<Uint8Array>
  let downlink: Stream | undefined
  const endCall = (stream: Stream, message: Message) => {
    if (ending === 'answers') stream.enqueue(event(answer(message)))
    if (ending === 'breaks off') {
      stream.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id"'))
    }
    if (ending === 'stops') void server.stop(true)
    else stream.close()
  }
  const eventStream = (start: (stream: Stream) => void) =>
    new Response(new ReadableStream({ start }), {
      headers: { 'content-type': 'text/event-stream' },
    })
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url)
      if (request.method === 'GET' && pathname === '/sse') {
        return eventStream((stream) => {
          downlink = stream
          stream.enqueue(event('/messages', 'endpoint'))
        })
      }
      if (request.method !== 'POST') return new Response(null, { status: 405 })
      const message = (await request.json()) as Message
      const isCall = message.method === 'tools/call'
      if (pathname === '/messages') {
        const stream = downlink as Stream
        if (isCall) setTimeout(() => endCall(stream, message), 50)
        else if (message.id !== undefined)
          stream.enqueue(event(answer(message)))
        return new Response(null, { status: 202 })
      }
      if (message.id === undefined) return new Response(null, { status: 202 })
      if (!isCall) return Response.json(answer(message))
      return eventStream((stream) => {
        stream.enqueue(new TextEncoder().encode(': working\n\n'))
        setTimeout(() => endCall(stream, message), 50)
      })
    },
  })
  cleanups.push(() => server.stop(true))
  return `http://127.0.0.1:${server.port}`
}

async function callNote(transport: 'sse' | 'streamable-http', ending: Ending) {
  const path = transport === 'sse' ? '/sse' : '/mcp'
  const connected = await connectMcpClient({
    name: 'custom-app',
    url: `${app(ending)}${path}`,
    transport,
  })
  if (!connected) throw new Error('The app did not connect')
  cleanups.push(() => connected.client.close())
  const call = () =>
    connected.tools.note.execute?.({}, {
      toolCallId: 'c1',
      messages: [],
    } as never)
  return { call }
}

describe.each(['streamable-http', 'sse'] as const)(
  'a tool call of a custom app over %s',
  (transport) => {
    it('brings its answer', async () => {
      const { call } = await callNote(transport, 'answers')
      expect(await call()).toMatchObject({
        content: [{ type: 'text', text: 'done' }],
      })
    })

    it.each(['closes', 'breaks off', 'stops'] as const)(
      'fails when the app %s before it answers',
      async (ending) => {
        const { call } = await callNote(transport, ending)
        await expect((async () => call())()).rejects.toThrow(
          'The connection to the app was lost before it answered.',
        )
        // The next call must not wait for the lost connection either.
        if (ending === 'stops' || transport === 'sse') {
          await expect((async () => call())()).rejects.toThrow()
        }
      },
    )
  },
)
