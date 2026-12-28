/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Hono } from 'hono'
import { StreamSocket } from '../stream-socket'
import type { Env } from '../types'
import { isRooExtensionOrigin } from '../utils/cors'
import { isLocalhostRequest } from '../utils/security'

interface StreamSocketRouteDeps {
  /** The whole API, so a request over a socket passes the same checks. */
  answer: (request: Request, env: Env['Bindings']) => Promise<Response>
}

/**
 * Opens a stream socket. A browser lets any page try to open a WebSocket to
 * this computer and always says which page it is, so only Roo's own extension
 * gets one.
 */
export function createStreamSocketRoute(deps: StreamSocketRouteDeps) {
  return new Hono<Env>().get('/', (c) => {
    const host = c.req.header('host') ?? ''
    const origin = c.req.header('origin') ?? ''
    if (!isLocalhostRequest(c) || !isRooExtensionOrigin(origin))
      return c.json({ error: 'Forbidden' }, 403)
    const { server } = c.env
    const handshake = c.req.raw
    const opener = { url: handshake.url, host, origin }
    const peer = server.requestIP(handshake)
    // Bun knows the sender of its own request object only.
    const env = {
      server: { requestIP: () => peer },
    } as unknown as Env['Bindings']
    const upgraded = server.upgrade(handshake, {
      data: new StreamSocket(opener, (request) => deps.answer(request, env)),
    })
    return upgraded
      ? new Response(null)
      : c.json({ error: 'WebSocket expected' }, 426)
  })
}
