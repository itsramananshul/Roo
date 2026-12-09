/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Mounts /browsing-memory and /ask-user on the composed API.
 *
 * These are attached imperatively rather than as further links of the
 * `createApiRoutes` method chain: that chain's inferred type sits close to
 * TypeScript's instantiation-depth limit (incremental type checks have hit
 * TS2589 on it), and every extra `.use`/`.route` link deepens it. Hono's `use`/`route` mutate the
 * app in place, so the runtime result is identical; the routes' own client
 * types are unaffected because the extension calls them with plain fetch.
 *
 * Both prefixes are extension-origin only: browsing memory is the text of
 * pages the user read, and ask-user answers steer a running agent. The phone
 * reaches /ask-user only through the remote gateway's allowlist.
 */

import type { BrowserSession } from '@browseros/browser-core/core/session'
import type { Hono } from 'hono'
import type { Env } from '../types'
import { requireTrustedAppOrigin } from '../utils/request-auth'
import { createAskUserRoutes } from './ask-user'
import { createBrowsingMemoryRoutes } from './browsing-memory'

// biome-ignore lint/suspicious/noExplicitAny: any schema; only the env is constrained.
export function mountRecallAndAskUserRoutes<T extends Hono<Env, any, any>>(
  app: T,
  deps: { browserSession?: BrowserSession | null },
): T {
  app.use('/browsing-memory/*', requireTrustedAppOrigin())
  app.use('/ask-user/*', requireTrustedAppOrigin())
  app.route(
    '/browsing-memory',
    createBrowsingMemoryRoutes({ browserSession: deps.browserSession }),
  )
  app.route('/ask-user', createAskUserRoutes())
  return app
}
