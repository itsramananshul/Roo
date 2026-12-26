/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Mounts /browsing-memory and /ask-user on the composed API, each behind the
 * extension-origin check.
 *
 * Both prefixes are extension-origin only: browsing memory is the text of
 * pages the user read, and ask-user answers steer a running agent. The phone
 * reaches /ask-user only through the remote gateway's allowlist (remote.ts).
 */

import type { BrowserSession } from '@roo/browser-core/core/session'
import type { Hono } from 'hono'
import type { Env } from '../types'
import { requireTrustedAppOrigin } from '../utils/request-auth'
import { type AskUserRouteDeps, createAskUserRoutes } from './ask-user'
import { createBrowsingMemoryRoutes } from './browsing-memory'

// biome-ignore lint/suspicious/noExplicitAny: any schema; only the env is constrained.
export function mountRecallAndAskUserRoutes<T extends Hono<Env, any, any>>(
  app: T,
  deps: {
    browserSession?: BrowserSession | null
    scheduledRunOf?: AskUserRouteDeps['scheduledRunOf']
  },
): T {
  app.use('/browsing-memory/*', requireTrustedAppOrigin())
  app.use('/ask-user/*', requireTrustedAppOrigin())
  app.route(
    '/browsing-memory',
    createBrowsingMemoryRoutes({ browserSession: deps.browserSession }),
  )
  app.route(
    '/ask-user',
    createAskUserRoutes({ scheduledRunOf: deps.scheduledRunOf }),
  )
  return app
}
