/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { APP_KEY_HEADER, APP_KEY_REQUIRED } from '@roo/shared/constants/app-key'
import type { HonoRequest, MiddlewareHandler } from 'hono'
import { isAppKey } from '../../lib/app-key'
import type { Env } from '../types'

/** They report only that the server is up, or refuse browsers themselves. */
const OPEN_PATHS = /^\/(system\/health|health|mcp)\/?$/

/**
 * Shown as an image, a frame or a tab, where a page cannot add a header. Each
 * needs something only a private answer gives: a file's path, a live code.
 */
const EMBEDDED_PATHS = /^\/(files\/raw|remote\/pairing\/qr\.svg)$/

/**
 * A page can show these but, unlike a fetch, not read them. Chrome's player
 * loads a sound or video opened in a tab a second time, from that tab.
 */
function isEmbed(request: HonoRequest): boolean {
  const dest = request.header('sec-fetch-dest')
  if (dest === 'audio' || dest === 'video') {
    return request.header('sec-fetch-site') === 'same-origin'
  }
  return (
    dest === 'image' ||
    dest === 'iframe' ||
    request.header('sec-fetch-mode') === 'navigate'
  )
}

/**
 * Refuses a browser request that does not say who sent it. Chrome leaves
 * Origin out of an extension page's GET, so without this any extension that
 * may reach 127.0.0.1 could read what Roo's own pages read. Roo's pages send
 * the app key instead (lib/app-key.ts).
 *
 * A request with an Origin is the origin check's to judge. One without
 * Sec-Fetch-Site is not from a browser (launchers, local tools).
 *
 * Not a complete barrier: an extension that may reach 127.0.0.1 and also has
 * declarativeNetRequestWithHostAccess can rewrite both headers. Nothing in a
 * request can stop that one; see docs/project/SECURITY.md.
 */
export function requireAppKey(): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (
      c.req.header('origin') !== undefined ||
      c.req.header('sec-fetch-site') === undefined ||
      isAppKey(c.req.header(APP_KEY_HEADER)) ||
      OPEN_PATHS.test(c.req.path) ||
      (EMBEDDED_PATHS.test(c.req.path) && isEmbed(c.req))
    ) {
      return next()
    }
    return c.json({ error: 'Forbidden', code: APP_KEY_REQUIRED }, 403)
  }
}
