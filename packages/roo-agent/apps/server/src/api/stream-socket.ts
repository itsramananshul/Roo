/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The server's end of a stream socket: answers one request of Roo's extension
 * over a WebSocket. Why, and what is sent: @roo/shared/constants/stream-socket.
 */

import {
  STREAM_SOCKET_DONE,
  type StreamSocketRequest,
  type StreamSocketResponse,
} from '@roo/shared/constants/stream-socket'
import { z } from 'zod'
import { logger } from '../lib/logger'

const MB = 1024 * 1024

/** Bun's own default, for every request but a dictation. */
export const MAX_BODY_BYTES = 128 * MB

const BAD_REQUEST = 1008
const BROKE_OFF = 1011

/** Only the answers that stay open; everything else goes over HTTP. */
const STREAMS = [
  /^POST \/chat$/,
  /^GET \/chat\/panels$/,
  /^GET \/chat\/[^/]+\/stream$/,
  /^GET \/ask-user\/events$/,
]

const RequestSchema = z.object({
  method: z.string(),
  path: z.string().startsWith('/'),
  contentType: z.string().optional(),
  bodyBytes: z.number().int().min(0),
}) satisfies z.ZodType<StreamSocketRequest>

type Socket = Bun.ServerWebSocket<StreamSocket>

export class StreamSocket {
  private request: StreamSocketRequest | undefined
  private readonly body: Uint8Array[] = []
  private missingBytes = 0
  private readonly gone = new AbortController()
  private onDrain: (() => void) | undefined

  /**
   * `opener` is what the browser said about the page when it opened the
   * socket; it counts for the request sent over it.
   */
  constructor(
    private readonly opener: { url: string; host: string; origin: string },
    private readonly answer: (request: Request) => Promise<Response>,
  ) {}

  receive(socket: Socket, message: string | Buffer): void {
    const request = this.accept(message)
    if (!request) {
      socket.close(BAD_REQUEST)
    } else if (request.bodyBytes > MAX_BODY_BYTES) {
      this.sendHead(socket, { status: 413 })
      socket.close(STREAM_SOCKET_DONE)
    } else if (this.missingBytes === 0) {
      void this.respond(socket, request)
    }
  }

  /** The request, or undefined for a frame that has no place in it. */
  private accept(message: string | Buffer): StreamSocketRequest | undefined {
    if (typeof message === 'string') {
      if (this.request) return undefined
      this.request = parseRequest(message)
      this.missingBytes = this.request?.bodyBytes ?? 0
    } else {
      if (message.byteLength > this.missingBytes) return undefined
      this.missingBytes -= message.byteLength
      this.body.push(message)
    }
    return this.request
  }

  drained(): void {
    this.onDrain?.()
  }

  closed(): void {
    this.gone.abort()
    this.onDrain?.()
  }

  private async respond(
    socket: Socket,
    sent: StreamSocketRequest,
  ): Promise<void> {
    const url = new URL(sent.path, this.opener.url)
    if (!STREAMS.some((each) => each.test(`${sent.method} ${url.pathname}`))) {
      socket.close(BAD_REQUEST)
      return
    }
    const { host, origin } = this.opener
    const headers = new Headers({ host, origin })
    if (sent.contentType) headers.set('content-type', sent.contentType)
    try {
      const response = await this.answer(
        new Request(url, {
          method: sent.method,
          headers,
          body: this.body.length > 0 ? Buffer.concat(this.body) : undefined,
          signal: this.gone.signal,
        }),
      )
      this.body.length = 0
      this.sendHead(socket, {
        status: response.status,
        contentType: response.headers.get('content-type') ?? undefined,
      })
      if (response.body) await this.pipe(response.body, socket)
      socket.close(STREAM_SOCKET_DONE)
    } catch (error) {
      if (!this.gone.signal.aborted) {
        logger.warn('Stream socket broke off', {
          path: url.pathname,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      socket.close(BROKE_OFF)
    }
  }

  private sendHead(socket: Socket, head: StreamSocketResponse): void {
    socket.send(JSON.stringify(head))
  }

  private async pipe(
    body: ReadableStream<Uint8Array>,
    socket: Socket,
  ): Promise<void> {
    const reader = body.getReader()
    const stop = () => void reader.cancel().catch(() => undefined)
    if (this.gone.signal.aborted) stop()
    this.gone.signal.addEventListener('abort', stop, { once: true })
    for (;;) {
      const { done, value } = await reader.read()
      if (done || this.gone.signal.aborted) return
      if (value.byteLength === 0) continue
      // Taken but not sent yet: the page reads slower than the agent writes.
      if (socket.send(value) === -1) await this.drain()
    }
  }

  private drain(): Promise<void> {
    return new Promise((resolve) => {
      this.onDrain = () => {
        this.onDrain = undefined
        resolve()
      }
    })
  }
}

/** Bun has one WebSocket handler per listener; each socket brings its own. */
export const streamSocketHandler: Bun.WebSocketHandler<StreamSocket> = {
  message: (socket, message) => socket.data.receive(socket, message),
  drain: (socket) => socket.data.drained(),
  close: (socket) => socket.data.closed(),
}

function parseRequest(message: string): StreamSocketRequest | undefined {
  try {
    return RequestSchema.safeParse(JSON.parse(message)).data
  } catch {
    return undefined
  }
}
