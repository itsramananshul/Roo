/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Hono } from 'hono'
import { getAppKey } from '../../lib/app-key'
import type { Env } from '../types'
import { isRooExtensionOrigin } from '../utils/cors'

/** Hands Roo's own extension the key for its GETs (lib/app-key.ts). */
export function createAppKeyRoute() {
  return new Hono<Env>().post('/', (c) => {
    if (!isRooExtensionOrigin(c.req.header('origin'))) {
      return c.json({ error: 'Forbidden' }, 403)
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ key: getAppKey() })
  })
}
