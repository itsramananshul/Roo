/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * HTTP surface of Roo's GitHub-release updater (see lib/updates). Mounted
 * behind requireTrustedAppOrigin: download and install change what runs on
 * the machine, so only the extension and loopback callers may reach them.
 */

import { Hono } from 'hono'
import {
  UpdateActionError,
  type UpdateService,
} from '../../lib/updates/update-service'
import type { ServerActivity } from '../services/server-activity'
import type { Env } from '../types'

/** Gives the install response time to reach the client before shutdown. */
const SHUTDOWN_DELAY_MS = 1000

interface UpdatesRouteDeps {
  service: UpdateService
  activity?: ServerActivity
  onShutdown?: () => void
}

function errorResponse(error: unknown) {
  if (error instanceof UpdateActionError) {
    return { body: { error: error.message }, status: error.status }
  }
  return {
    body: { error: error instanceof Error ? error.message : String(error) },
    status: 500 as const,
  }
}

/**
 * Typed as a plain Hono<Env>: the extension calls these routes with fetch, not
 * the hc RPC client, and keeping their schema out of createApiRoutes' chained
 * type keeps that inferred type shallower (tsc emits it as a declaration).
 */
export function createUpdatesRoutes(deps: UpdatesRouteDeps): Hono<Env> {
  const { service } = deps
  return new Hono<Env>()
    .get('/status', async (c) => {
      const refresh = ['1', 'true'].includes(c.req.query('refresh') ?? '')
      return c.json(await service.getStatus({ refresh }))
    })
    .post('/download', async (c) => {
      try {
        return c.json(await service.startDownload(), 202)
      } catch (error) {
        const { body, status } = errorResponse(error)
        return c.json(body, status)
      }
    })
    .post('/install', async (c) => {
      // Installing quits Roo; refuse while an agent is mid-task unless the
      // user explicitly confirmed (`?force=1`), so work is not cut off.
      const force = ['1', 'true'].includes(c.req.query('force') ?? '')
      if (!force && deps.activity?.isBusy()) {
        return c.json(
          { error: 'Roo is busy with a task. Let it finish, then install.' },
          409,
        )
      }
      try {
        const result = await service.install({
          onExit: () => {
            if (deps.onShutdown) setTimeout(deps.onShutdown, SHUTDOWN_DELAY_MS)
          },
        })
        return c.json(result, 202)
      } catch (error) {
        const { body, status } = errorResponse(error)
        return c.json(body, status)
      }
    })
}
