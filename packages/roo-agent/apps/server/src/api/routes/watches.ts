/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Page watches: "watch this page and tell me what changed".
 *
 * CRUD over the watch store, the per-watch change history, an on-demand check,
 * and GET /changes?since=<ms>&after=<row>, which the extension background polls
 * each minute to raise system notifications. Periodic checks themselves run in
 * the server (lib/watches/watch-runner.ts), not in response to these requests.
 */

import { zValidator } from '@hono/zod-validator'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { Hono } from 'hono'
import { z } from 'zod'
import { checkWatch } from '../../lib/watches/watch-checker'
import {
  defaultWatchName,
  MAX_WATCH_INTERVAL_MINUTES,
  MAX_WATCH_NAME_CHARS,
  MAX_WATCH_SELECTOR_CHARS,
  MIN_WATCH_INTERVAL_MINUTES,
  normalizeWatchUrl,
} from '../../lib/watches/watch-input'
import {
  dbPageWatchStore,
  type PageWatchStore,
  toPublicWatch,
} from '../../lib/watches/watch-store'
import type { Env } from '../types'

const IdParamSchema = z.object({ watchId: z.string().min(1) })

const UrlSchema = z
  .string()
  .min(1)
  .refine((value) => normalizeWatchUrl(value) !== null, {
    message: 'url must be an http(s) address',
  })
  .transform((value) => normalizeWatchUrl(value) as string)

const IntervalSchema = z
  .number()
  .int()
  .min(MIN_WATCH_INTERVAL_MINUTES)
  .max(MAX_WATCH_INTERVAL_MINUTES)

const SelectorSchema = z
  .string()
  .trim()
  .max(MAX_WATCH_SELECTOR_CHARS)
  .nullish()
  .transform((value) => (value ? value : null))

const CreateWatchSchema = z.object({
  url: UrlSchema,
  name: z.string().trim().max(MAX_WATCH_NAME_CHARS).optional(),
  selector: SelectorSchema,
  intervalMinutes: IntervalSchema.optional(),
  enabled: z.boolean().optional(),
  notify: z.boolean().optional(),
})

const UpdateWatchSchema = z.object({
  url: UrlSchema.optional(),
  name: z.string().trim().min(1).max(MAX_WATCH_NAME_CHARS).optional(),
  // Absent leaves the selector alone; null or "" clears it.
  selector: z
    .string()
    .trim()
    .max(MAX_WATCH_SELECTOR_CHARS)
    .nullable()
    .optional()
    .transform((value) => (value === undefined ? undefined : value || null)),
  intervalMinutes: IntervalSchema.optional(),
  enabled: z.boolean().optional(),
  notify: z.boolean().optional(),
})

const ChangesQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
  /** `lastRow` of the previous answer; finds changes the clock would hide. */
  after: z.coerce.number().int().min(0).optional(),
})

export interface WatchRoutesOptions {
  store?: PageWatchStore
  /** The browser used by check-now; without one it falls back to fetch. */
  browserSession?: BrowserSession | null
  /** Injectable check for tests. Defaults to checkWatch with the store above. */
  check?: typeof checkWatch
}

export function createWatchRoutes(options: WatchRoutesOptions = {}) {
  const store = options.store ?? dbPageWatchStore
  const check = options.check ?? checkWatch

  return (
    new Hono<Env>()
      .get('/', async (c) => {
        const watches = await store.list()
        return c.json({ watches: watches.map(toPublicWatch) })
      })
      .post('/', zValidator('json', CreateWatchSchema), async (c) => {
        const input = c.req.valid('json')
        const watch = await store.create({
          ...input,
          name: input.name || defaultWatchName(input.url),
        })
        return c.json({ watch: toPublicWatch(watch) }, 201)
      })
      // Registered before '/:watchId' so "changes" is not read as an id.
      .get('/changes', zValidator('query', ChangesQuerySchema), async (c) => {
        // Read the clock and the last row before the query: the caller passes
        // both back next time, and a check recorded while this runs is then
        // still newer than they are.
        const { since, after } = c.req.valid('query')
        const now = Date.now()
        const lastRow = await store.lastCheckRow()
        const changes = await store.listChangesSince(since, after)
        return c.json({ changes, now, lastRow })
      })
      .get('/:watchId', zValidator('param', IdParamSchema), async (c) => {
        const watch = await store.get(c.req.valid('param').watchId)
        if (!watch) return c.json({ error: 'Unknown watch' }, 404)
        return c.json({ watch: toPublicWatch(watch) })
      })
      .patch(
        '/:watchId',
        zValidator('param', IdParamSchema),
        zValidator('json', UpdateWatchSchema),
        async (c) => {
          const watch = await store.update(
            c.req.valid('param').watchId,
            c.req.valid('json'),
          )
          if (!watch) return c.json({ error: 'Unknown watch' }, 404)
          return c.json({ watch: toPublicWatch(watch) })
        },
      )
      .delete('/:watchId', zValidator('param', IdParamSchema), async (c) => {
        const deleted = await store.remove(c.req.valid('param').watchId)
        if (!deleted) return c.json({ error: 'Unknown watch' }, 404)
        return c.json({ success: true })
      })
      .get(
        '/:watchId/checks',
        zValidator('param', IdParamSchema),
        async (c) => {
          const watchId = c.req.valid('param').watchId
          if (!(await store.get(watchId))) {
            return c.json({ error: 'Unknown watch' }, 404)
          }
          return c.json({ checks: await store.listChecks(watchId) })
        },
      )
      .post(
        '/:watchId/check-now',
        zValidator('param', IdParamSchema),
        async (c) => {
          const watchId = c.req.valid('param').watchId
          const watch = await store.get(watchId)
          if (!watch) return c.json({ error: 'Unknown watch' }, 404)
          const { outcome, check: row } = await check(watch, {
            store,
            browserSession: options.browserSession,
          })
          const updated = (await store.get(watchId)) ?? watch
          return c.json({
            watch: toPublicWatch(updated),
            check: row,
            changed: outcome.ok ? outcome.changed : false,
            error: outcome.ok ? null : outcome.error,
          })
        },
      )
  )
}
