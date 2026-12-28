/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Settings for secrets Roo keeps for the user: two-factor keys for
 * `totp_fill` (off until the user turns them on) and the sessions agents
 * saved with `storage_state`. Extension origin only. Keys and session
 * contents go in and never come back out: responses carry sites, labels,
 * origins and counts.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  getStorageStateStore,
  type StorageStateStore,
} from '../../lib/vault/storage-state'
import {
  getTotpStore,
  TOTP_LIMITS,
  type TotpStore,
} from '../../lib/vault/totp-store'
import type { Env } from '../types'

const TotpSettingsSchema = z.object({ enabled: z.boolean() })

const TotpAddSchema = z.object({
  site: z.string().min(1).max(TOTP_LIMITS.MAX_SITE_CHARS),
  key: z.string().min(1).max(TOTP_LIMITS.MAX_KEY_CHARS),
  label: z.string().max(TOTP_LIMITS.MAX_LABEL_CHARS).optional(),
})

export interface SecretsRouteDeps {
  totp?: () => TotpStore
  storageStates?: () => StorageStateStore
}

export function createSecretsRoutes(deps: SecretsRouteDeps = {}) {
  const totp = deps.totp ?? getTotpStore
  const states = deps.storageStates ?? getStorageStateStore
  return new Hono<Env>()
    .use(async (c, next) => {
      await totp().recover?.()
      await states().recover?.()
      await next()
      c.header('Cache-Control', 'no-store')
    })
    .get('/totp', (c) => c.json(totp().settings()))
    .put('/totp/settings', zValidator('json', TotpSettingsSchema), async (c) =>
      c.json(await totp().setEnabled(c.req.valid('json').enabled)),
    )
    .post('/totp', zValidator('json', TotpAddSchema), async (c) => {
      try {
        const entry = await totp().add(c.req.valid('json'))
        return c.json({ entry, settings: totp().settings() }, 201)
      } catch (error) {
        return c.json(
          {
            error:
              error instanceof Error
                ? error.message
                : 'Could not save the key.',
          },
          400,
        )
      }
    })
    .delete('/totp/:id', async (c) => {
      const removed = await totp().remove(c.req.param('id'))
      if (!removed) return c.json({ error: 'No such key' }, 404)
      return c.json(totp().settings())
    })
    .get('/storage-states', async (c) =>
      c.json({ states: await states().list() }),
    )
    .delete('/storage-states/:id', async (c) => {
      const removed = await states().remove(c.req.param('id'))
      if (!removed) return c.json({ error: 'No such session' }, 404)
      return c.json({ states: await states().list() })
    })
}
