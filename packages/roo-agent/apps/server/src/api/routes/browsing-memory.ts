/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Browsing memory: settings, capture, search and deletion.
 *
 * POST /capture is what the extension background calls when a tab finishes
 * loading (entrypoints/background/browsingMemoryCapture.ts). It answers at
 * once with the decision; the page itself is read later by the capturer
 * (lib/browsing-memory/browsing-capture.ts). Everything here describes what
 * the user reads, so the whole prefix is extension-origin only.
 *
 * /site-recipes counts and forgets the site steps the agent learned from
 * chats (lib/action-cache/site-recipes.ts); deleting every remembered page
 * forgets them too.
 */

import { zValidator } from '@hono/zod-validator'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  dbSiteRecipeStore,
  type SiteRecipeStore,
} from '../../lib/action-cache/site-recipe-store'
import { BrowsingMemoryCapturer } from '../../lib/browsing-memory/browsing-capture'
import {
  type BrowsingMemorySettings,
  type BrowsingMemoryStore,
  dbBrowsingMemoryStore,
  MAX_RETENTION_DAYS,
  MAX_SEARCH_LIMIT,
  MIN_RETENTION_DAYS,
} from '../../lib/browsing-memory/browsing-store'
import {
  DEFAULT_EXCLUDED_DOMAINS,
  MAX_DOMAIN_CHARS,
  MAX_EXCLUDED_DOMAINS,
  normalizeDomainEntry,
} from '../../lib/browsing-memory/exclusions'
import { CdpTabReader } from '../../lib/browsing-memory/page-reader'
import { parseSince } from '../../lib/browsing-memory/recall-tool'
import type { Env } from '../types'

const DomainListSchema = z
  .array(z.string().max(MAX_DOMAIN_CHARS))
  .max(MAX_EXCLUDED_DOMAINS)

const SettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  retentionDays: z
    .number()
    .int()
    .min(MIN_RETENTION_DAYS)
    .max(MAX_RETENTION_DAYS)
    .optional(),
  excludedDomains: DomainListSchema.optional(),
  pausedHosts: DomainListSchema.optional(),
})

const CaptureSchema = z.object({
  tabId: z.number().int().nonnegative(),
  url: z.string().min(1).max(8_192),
  title: z.string().max(2_000).optional(),
})

const PauseSchema = z.object({
  host: z.string().min(1).max(MAX_DOMAIN_CHARS),
  paused: z.boolean(),
})

const SearchQuerySchema = z.object({
  q: z.string().trim().max(300).default(''),
  since: z.string().max(40).optional(),
  site: z.string().max(MAX_DOMAIN_CHARS).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
})

const IdParamSchema = z.object({ id: z.string().uuid() })

export interface BrowsingMemoryRouteDeps {
  browserSession?: BrowserSession | null
  store?: BrowsingMemoryStore
  capturer?: BrowsingMemoryCapturer
  siteRecipes?: Pick<SiteRecipeStore, 'count' | 'clearAll'>
}

async function settingsView(
  store: BrowsingMemoryStore,
  settings?: BrowsingMemorySettings,
) {
  const [current, pageCount] = await Promise.all([
    settings ?? store.getSettings(),
    store.countPages(),
  ])
  return {
    ...current,
    pageCount,
    defaultExcludedDomains: [...DEFAULT_EXCLUDED_DOMAINS],
  }
}

export function createBrowsingMemoryRoutes(deps: BrowsingMemoryRouteDeps = {}) {
  const store = deps.store ?? dbBrowsingMemoryStore
  const siteRecipes = deps.siteRecipes ?? dbSiteRecipeStore
  const capturer =
    deps.capturer ??
    new BrowsingMemoryCapturer({
      store,
      reader: deps.browserSession
        ? new CdpTabReader(deps.browserSession)
        : null,
    })

  return new Hono<Env>()
    .get('/settings', async (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(await settingsView(store))
    })
    .put('/settings', zValidator('json', SettingsPatchSchema), async (c) => {
      const patch = c.req.valid('json')
      const before = await store.getSettings()
      const next = await store.updateSettings(patch)
      // A newly excluded domain should not keep what was already indexed.
      const added = next.excludedDomains.filter(
        (domain) => !before.excludedDomains.includes(domain),
      )
      await store.deleteHosts(added)
      if (next.retentionDays < before.retentionDays) {
        await store.purgeExpired()
      }
      return c.json(await settingsView(store, next))
    })
    .post('/pause', zValidator('json', PauseSchema), async (c) => {
      const { host, paused } = c.req.valid('json')
      const normalized = normalizeDomainEntry(host)
      if (!normalized) return c.json({ error: 'Not a site name' }, 400)
      const current = await store.getSettings()
      const pausedHosts = paused
        ? [...current.pausedHosts.filter((h) => h !== normalized), normalized]
        : current.pausedHosts.filter((h) => h !== normalized)
      const next = await store.updateSettings({ pausedHosts })
      return c.json(await settingsView(store, next))
    })
    .post('/capture', zValidator('json', CaptureSchema), async (c) => {
      const decision = await capturer.submit(c.req.valid('json'))
      return c.json(decision, decision.status === 'queued' ? 202 : 200)
    })
    .get('/search', zValidator('query', SearchQuerySchema), async (c) => {
      const { q, since, site, limit } = c.req.valid('query')
      c.header('Cache-Control', 'no-store')
      let sinceMs: number | undefined
      if (since) {
        const parsed = parseSince(since, Date.now())
        if (parsed === null) return c.json({ error: 'Unreadable since' }, 400)
        sinceMs = parsed
      }
      const pages = await store.search({
        query: q,
        since: sinceMs,
        site,
        limit,
      })
      return c.json({ query: q, pages })
    })
    .delete('/pages', async (c) => {
      // First, so a page being read right now is not saved after the delete.
      capturer.reset()
      const deleted = await store.deleteAll()
      const siteRecipesDeleted = await siteRecipes.clearAll()
      return c.json({ deleted, siteRecipesDeleted })
    })
    .get('/site-recipes', async (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json({ count: await siteRecipes.count() })
    })
    .delete('/site-recipes', async (c) =>
      c.json({ deleted: await siteRecipes.clearAll() }),
    )
    .delete('/pages/:id', zValidator('param', IdParamSchema), async (c) => {
      const deleted = await store.deletePage(c.req.valid('param').id)
      if (!deleted) return c.json({ error: 'Unknown page' }, 404)
      return c.json({ deleted: 1 })
    })
}
