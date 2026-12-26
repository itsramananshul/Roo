/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Tells the app once that a damaged database was replaced (see lib/db/damaged).
 * Mounted behind requireTrustedAppOrigin: the message holds a path that names
 * the user's account.
 */

import { dirname } from 'node:path'
import { Hono } from 'hono'
import { getDbHandle } from '../../lib/db'
import { dismissNotice, readNotice } from '../../lib/db/damaged/notice'
import type { Env } from '../types'

export function createDatabaseNoticeRoutes(
  deps: { folder: () => string } = {
    folder: () => dirname(getDbHandle().path),
  },
): Hono<Env> {
  return new Hono<Env>()
    .get('/', (c) => c.json({ notice: readNotice(deps.folder()) }))
    .delete('/:id', (c) => {
      dismissNotice(deps.folder(), c.req.param('id'))
      return c.json({ notice: readNotice(deps.folder()) })
    })
}
