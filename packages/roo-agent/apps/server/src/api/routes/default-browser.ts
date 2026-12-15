/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Settings > Default browser (see lib/default-browser). Mounted behind
 * requireTrustedAppOrigin: making Roo the default changes how this computer
 * opens every link, so only Roo's own pages may ask.
 */

import { Hono } from 'hono'
import {
  DefaultBrowserError,
  type DefaultBrowserService,
} from '../../lib/default-browser/default-browser-service'
import type { Env } from '../types'

export function createDefaultBrowserRoutes(deps: {
  service: DefaultBrowserService
}): Hono<Env> {
  const { service } = deps
  return new Hono<Env>()
    .get('/', async (c) => c.json(await service.getStatus()))
    .post('/', async (c) => {
      try {
        return c.json(await service.makeDefault())
      } catch (error) {
        if (error instanceof DefaultBrowserError) {
          return c.json({ error: error.message }, error.status)
        }
        return c.json(
          { error: error instanceof Error ? error.message : String(error) },
          500,
        )
      }
    })
}
