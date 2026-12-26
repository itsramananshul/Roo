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
import { QUIT_SECRET_HEADER } from '../../lib/updates/installer'
import {
  type DownloadsBrowser,
  findOpenDownloads,
  type OpenDownloads,
} from '../../lib/updates/open-downloads'
import {
  UpdateActionError,
  type UpdateService,
} from '../../lib/updates/update-service'
import { rejectBrowserFetch } from '../middleware/reject-browser-fetch'
import type { ServerActivity } from '../services/server-activity'
import type { Env } from '../types'

interface UpdatesRouteDeps {
  service: UpdateService
  activity?: ServerActivity
  browserSession?: {
    readonly protocol: DownloadsBrowser & {
      Browser: { close(): Promise<unknown> }
    }
  }
}

/** What closing Roo now would stop, or null when that is nothing. */
function downloadsWarning({
  unfinished,
  unseen,
}: OpenDownloads): string | null {
  if (unfinished === 1) {
    return "A download isn't finished and would stop. Let it finish, then install."
  }
  if (unfinished > 1) {
    return `${unfinished} downloads aren't finished and would stop. Let them finish, then install.`
  }
  return unseen
    ? "Roo can't see the downloads of every open window. If one is still running, for example in an Incognito window, it would stop."
    : null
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
      if (c.req.query('downloads') !== 'stop') {
        const error = downloadsWarning(
          await findOpenDownloads(deps.browserSession?.protocol),
        )
        if (error) return c.json({ error, downloads: true }, 409)
      }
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
        // The install helper quits Roo itself (this server included), so the
        // route only reports that it started.
        const result = await service.install()
        return c.json(result, 202)
      } catch (error) {
        const { body, status } = errorResponse(error)
        return c.json(body, status)
      }
    })
    .post('/quit', rejectBrowserFetch(), async (c) => {
      // Only the install helper may ask: no page, extension or phone, and no
      // other program. Quitting saves everything, but with an unfinished
      // download the browser would first ask a question and stand still, so
      // then the helper has to close it in another way.
      const secret = c.req.header(QUIT_SECRET_HEADER)
      if (!(await service.isQuitSecret(secret))) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      const browser = deps.browserSession?.protocol
      const { unfinished, unseen } = await findOpenDownloads(browser)
      if (!browser || unfinished > 0 || unseen) {
        return c.json({ error: 'A download may be unfinished.' }, 409)
      }
      await browser.Browser.close()
      return c.json({ quitting: true })
    })
}
