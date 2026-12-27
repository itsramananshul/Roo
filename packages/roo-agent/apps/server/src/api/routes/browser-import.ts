/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * "Import from another browser" for the settings page. Only Roo's own
 * extension may call it: the prefix guard in routes/index.ts checks for a
 * loopback request, and every route here also requires one of Roo's exact
 * extension origins, so another extension or a localhost page is refused.
 * The one exception is a GET with no Origin, which is how Chrome sends an
 * extension page's GET; that only lists profiles, and a browser must send the
 * app key with it (middleware/require-app-key.ts).
 * Lists browser profiles on this Mac, returns
 * bookmarks and recent history for the extension to write, and prepares
 * password CSV files for the password manager. Passwords are never in a
 * response: only the private file's path is.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  BrowserImportError,
  BrowserImportService,
} from '../../lib/browser-import/browser-import-service'
import {
  IMPORT_LIMITS,
  isImportSupported,
} from '../../lib/browser-import/browsers'
import { ImportAccessError } from '../../lib/browser-import/files'
import { logger } from '../../lib/logger'
import type { Env } from '../types'
import { isRooExtensionOrigin } from '../utils/cors'

/** macOS System Settings → Privacy & Security → Full Disk Access. */
const FULL_DISK_ACCESS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'

const SourceSchema = z.object({ sourceId: z.string().min(1).max(300) })

export interface BrowserImportRouteDeps {
  service?: BrowserImportService
  platform?: NodeJS.Platform
  openUrl?: (url: string) => Promise<void>
}

async function openWithMacOS(url: string): Promise<void> {
  const proc = Bun.spawn(['/usr/bin/open', url], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  if ((await proc.exited) !== 0)
    throw new Error('Could not open System Settings')
}

function failure(error: unknown) {
  if (error instanceof ImportAccessError) {
    return {
      status: 403 as const,
      body: { error: error.message, code: error.problem },
    }
  }
  if (error instanceof BrowserImportError) {
    const status = error.code === 'unknown-source' ? 404 : 400
    return {
      status: status as 400 | 404,
      body: { error: error.message, code: error.code },
    }
  }
  // Messages from file and SQLite errors can carry paths; keep them in the
  // log and send a plain sentence.
  logger.warn('Browser import failed', {
    message: error instanceof Error ? error.message : String(error),
  })
  return {
    status: 500 as const,
    body: {
      error: "Roo couldn't read that browser's data.",
      code: 'read-failed',
    },
  }
}

export function createBrowserImportRoutes(deps: BrowserImportRouteDeps = {}) {
  const service = deps.service ?? new BrowserImportService()
  const platform = deps.platform ?? process.platform
  const openUrl = deps.openUrl ?? openWithMacOS
  const supported = isImportSupported(platform)

  // Password files a stopped server left behind go as soon as it is back.
  void service.passwordFiles.sweepLeftovers()

  return new Hono<Env>()
    .use(async (c, next) => {
      // Bookmarks, history and saved passwords: Roo's extension only.
      // Chrome sends no Origin on an extension page's GET, so a GET without
      // one is let through (it only lists profiles, and a web page's
      // cross-origin fetch always carries its Origin). Every other method
      // must carry Roo's exact extension origin.
      const origin = c.req.header('origin')
      const allowed =
        origin === undefined
          ? c.req.method === 'GET'
          : isRooExtensionOrigin(origin)
      if (!allowed) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      await next()
      c.header('Cache-Control', 'no-store')
      return undefined
    })
    .get('/sources', async (c) => {
      if (!supported) return c.json({ supported, sources: [] })
      try {
        return c.json({
          supported,
          sources: await service.listSources(),
          limits: {
            historyEntries: IMPORT_LIMITS.MAX_HISTORY_ENTRIES,
            historyDays: IMPORT_LIMITS.HISTORY_DAYS,
          },
        })
      } catch (error) {
        const { status, body } = failure(error)
        return c.json(body, status)
      }
    })
    .post('/bookmarks', zValidator('json', SourceSchema), async (c) => {
      try {
        const bookmarks = await service.readBookmarks(
          c.req.valid('json').sourceId,
        )
        return c.json({ bookmarks })
      } catch (error) {
        const { status, body } = failure(error)
        return c.json(body, status)
      }
    })
    .post('/history', zValidator('json', SourceSchema), async (c) => {
      try {
        const entries = await service.readHistory(c.req.valid('json').sourceId)
        return c.json({ entries })
      } catch (error) {
        const { status, body } = failure(error)
        return c.json(body, status)
      }
    })
    .post('/passwords', zValidator('json', SourceSchema), async (c) => {
      try {
        const result = await service.exportPasswords(
          c.req.valid('json').sourceId,
        )
        return c.json(result)
      } catch (error) {
        const { status, body } = failure(error)
        return c.json(body, status)
      }
    })
    .delete('/passwords/files', async (c) =>
      c.json({
        removed: await service.passwordFiles.clear(c.req.query('directory')),
      }),
    )
    .post('/open-full-disk-access', async (c) => {
      if (platform !== 'darwin') {
        return c.json({ error: 'Only available on macOS' }, 400)
      }
      try {
        await openUrl(FULL_DISK_ACCESS_URL)
        return c.json({ opened: true })
      } catch {
        return c.json({ error: 'Could not open System Settings' }, 500)
      }
    })
}
