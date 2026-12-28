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
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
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
  toUrlHost,
  unreadableDomainEntries,
} from '../../lib/browsing-memory/exclusions'
import { CdpTabReader } from '../../lib/browsing-memory/page-reader'
import { parseSince } from '../../lib/browsing-memory/recall-tool'
import type { Env } from '../types'

const MAX_URL_CHARS = 8_192

// Entries may be pasted addresses, so they get the room of a URL; the site
// name read from each is held to MAX_DOMAIN_CHARS.
const DomainListSchema = z
  .array(z.string().max(MAX_URL_CHARS))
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
  url: z.string().min(1).max(MAX_URL_CHARS),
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

/** Names the lines of a site list that hold no single site name. */
function unreadableSitesMessage(entries: readonly string[]): string {
  const shown = entries
    .slice(0, 3)
    .map((entry) => (entry.length > 60 ? `${entry.slice(0, 60)}…` : entry))
  const more = entries.length - shown.length
  return `Not saved. Put one site on each line, like example.com. Could not read: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** How long after an agent's last step a capture may still be of its page. */
const LATE_CAPTURE_MS = 60_000

export function createBrowsingMemoryRoutes(deps: BrowsingMemoryRouteDeps = {}) {
  const store = deps.store ?? dbBrowsingMemoryStore
  const siteRecipes = deps.siteRecipes ?? dbSiteRecipeStore
  const browserSession = deps.browserSession
  const capturer =
    deps.capturer ??
    new BrowsingMemoryCapturer({
      store,
      reader: browserSession ? new CdpTabReader(browserSession) : null,
      isAgentOpened: browserSession
        ? (tabId) => {
            const ownership = tabOwnershipOf(browserSession)
            const claim = ownership.get(tabId)
            // His own tab: he handed it over, or the agent may use it because
            // of Full access.
            if (!claim || claim.mark || claim.handedOver || claim.fullAccess) {
              return false
            }
            // The claim outlives the run; what the user opens there later is
            // the user's. A page the run just left may still be captured.
            return (
              ownership.isLive(claim) ||
              Date.now() - claim.lastUsedAt < LATE_CAPTURE_MS
            )
          }
        : undefined,
    })

  return new Hono<Env>()
    .get('/settings', async (c) => {
      c.header('Cache-Control', 'no-store')
      return c.json(await settingsView(store))
    })
    .put('/settings', zValidator('json', SettingsPatchSchema), async (c) => {
      const patch = c.req.valid('json')
      // Dropping a line silently would leave that site remembered.
      const unreadable = unreadableDomainEntries([
        ...(patch.excludedDomains ?? []),
        ...(patch.pausedHosts ?? []),
      ])
      if (unreadable.length > 0) {
        return c.json({ error: unreadableSitesMessage(unreadable) }, 400)
      }
      const before = await store.getSettings()
      const next = await store.updateSettings(patch)
      // An excluded domain should not keep what was already indexed.
      await store.deleteHosts(next.excludedDomains)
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
        ? [normalized, ...current.pausedHosts.filter((h) => h !== normalized)]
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
      if (site) {
        const normalized = normalizeDomainEntry(site)
        if (!normalized || !toUrlHost(normalized)) {
          return c.json({ error: 'Not a site name' }, 400)
        }
      }
      const pages = await store.search({
        query: q,
        since: sinceMs,
        site,
        limit,
        prefix: true,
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
