/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { MiddlewareHandler } from 'hono'
import type { Env } from '../types'

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/**
 * Refuses a request addressed to any name but this computer's own. A web page
 * can point its host name at 127.0.0.1 (DNS rebinding); its GETs then come
 * from this machine and carry no Origin, so only Host gives them away.
 *
 * /mcp is left out: a client in a container reaches this computer by another
 * name, and that endpoint refuses browsers itself (reject-browser-fetch.ts).
 */
export function requireLoopbackHost(): MiddlewareHandler<Env> {
  return async (c, next) => {
    const host = c.req.header('host')
    if (host === undefined || LOOPBACK_HOST.test(host)) return next()
    if (c.req.path === '/mcp' || c.req.path.startsWith('/mcp/')) return next()
    return c.json(
      {
        error: {
          name: 'ForbiddenHost',
          message: 'Host not allowed',
          code: 'FORBIDDEN_HOST',
          statusCode: 403,
        },
      },
      403,
    )
  }
}
