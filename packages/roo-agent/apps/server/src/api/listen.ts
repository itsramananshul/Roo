/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Starts one listener for the HTTP API and decides how large a request may be.
 *
 * Bun has a single size limit per listener, and its default stops a dictation
 * for the on-device engines after 70 minutes. The listener for this computer
 * therefore accepts more, and everything but a dictation is held to Bun's
 * default here.
 */

import type { Hono } from 'hono'
import { websocket } from 'hono/bun'
import type { Env } from './types'

const MB = 1024 * 1024

/** Bun's own default, for every request but a dictation. */
const MAX_BODY_BYTES = 128 * MB

/** 3.5 hours of the 16 kHz 16-bit WAV the panel sends. It is held in memory. */
const MAX_DICTATION_BYTES = 384 * MB

export interface ListenOptions {
  port: number
  hostname: string
  /** Off for the phone's listeners: a phone never sends a dictation. */
  longDictation?: boolean
}

export function listen(app: Hono<Env>, options: ListenOptions) {
  const { port, hostname, longDictation = false } = options
  return Bun.serve({
    port,
    hostname,
    idleTimeout: 0,
    maxRequestBodySize: longDictation ? MAX_DICTATION_BYTES : MAX_BODY_BYTES,
    fetch: (request, server) =>
      !longDictation || isDictation(request)
        ? app.fetch(request, { server })
        : fetchLimited(app, request, server),
    websocket,
  })
}

function isDictation(request: Request): boolean {
  return (
    request.method === 'POST' && new URL(request.url).pathname === '/transcribe'
  )
}

/** Answers a request whose body may not pass MAX_BODY_BYTES. */
async function fetchLimited(
  app: Hono<Env>,
  request: Request,
  server: Bun.Server<unknown>,
): Promise<Response> {
  const tooLarge = () => new Response(null, { status: 413 })
  const declared = request.headers.get('content-length')
  if (Number(declared) > MAX_BODY_BYTES) return tooLarge()
  if (declared !== null || !request.body) return app.fetch(request, { server })

  // A body sent in chunks does not say its size, so it is counted on the way.
  let received = 0
  const counted = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > MAX_BODY_BYTES) {
          controller.error(new Error('Request body is too large'))
        } else {
          controller.enqueue(chunk)
        }
      },
    }),
  )
  const response = await app.fetch(new Request(request, { body: counted }), {
    // Bun knows the sender of its own request object only.
    server: { requestIP: () => server.requestIP(request) },
  })
  return received > MAX_BODY_BYTES ? tooLarge() : response
}
