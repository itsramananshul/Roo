/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { MiddlewareHandler } from 'hono'
import type { Env } from '../types'

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * While phone control is on, the whole app is also served on the LAN
 * addresses (lan-listeners.ts). Only the phone gateway under /remote is meant
 * for other devices; everything else, the MCP endpoint above all (it drives
 * the user's signed-in browser), must answer only peers on this machine.
 *
 * Requests not served by Bun (in-process `app.request` in tests) carry no
 * socket address and pass; production always runs under Bun.serve.
 */
export function requireLoopbackPeer(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const server = c.env?.server
    if (!server) return next()
    const peer = server.requestIP(c.req.raw)
    if (peer && LOOPBACK_ADDRESSES.has(peer.address)) return next()
    return c.json(
      {
        error: {
          name: 'ForbiddenRemotePeer',
          message: 'Only Roo on this computer can use this endpoint',
          code: 'FORBIDDEN_REMOTE_PEER',
          statusCode: 403,
        },
      },
      403,
    )
  }
}
