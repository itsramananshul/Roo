/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The `recall` agent tool: "that article about X I read last week".
 *
 * Registered in SERVER_TOOL_FACTORIES (api/services/mcp/server-tools.ts), so
 * native and ACP agents both get it. It searches only the local browsing
 * memory index; when the user never turned browsing memory on, it says so
 * instead of returning an empty list that reads like "you never saw it".
 * Snippets are page text, so the result is wrapped as untrusted content.
 */

import {
  defineTool,
  errorResult,
  textResult,
} from '@roo/browser-mcp/tools/framework'
import { wrapUntrusted } from '@roo/browser-mcp/tools/trust-boundary'
import { z } from 'zod/v4'
import type { ServerToolFactory } from '../../api/services/mcp/server-tools'
import {
  type BrowsingMemoryStore,
  type BrowsingPageHit,
  dbBrowsingMemoryStore,
  MAX_SEARCH_LIMIT,
} from './browsing-store'
import { normalizeDomainEntry, toUrlHost } from './exclusions'

const DEFAULT_RECALL_LIMIT = 8
const UNIT_MS: Record<string, number> = {
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
}

/**
 * `since` as epoch ms: an ISO date/time ("2026-11-30"), or a relative age
 * like "36h", "7d" or "2w". Null when it cannot be read.
 */
export function parseSince(value: string, now: number): number | null {
  const trimmed = value.trim().toLowerCase()
  const relative = /^(\d{1,4})\s*([hdw])$/.exec(trimmed)
  if (relative) {
    return now - Number(relative[1]) * (UNIT_MS[relative[2]] ?? 0)
  }
  const parsed = Date.parse(value.trim())
  return Number.isFinite(parsed) ? parsed : null
}

function formatHit(hit: BrowsingPageHit, index: number): string {
  const visited = new Date(hit.visitedAt).toISOString()
  const visits = hit.visitCount > 1 ? ` (${hit.visitCount} visits)` : ''
  return [
    `${index + 1}. ${hit.title || hit.host}`,
    `   ${hit.url}`,
    `   last visited ${visited}${visits}`,
    hit.snippet ? `   "${hit.snippet}"` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export function createRecallToolFactory(
  store: BrowsingMemoryStore = dbBrowsingMemoryStore,
  now: () => number = Date.now,
): ServerToolFactory {
  return () =>
    defineTool({
      name: 'recall',
      description:
        'Search pages the user has visited in Roo (their private, opt-in browsing memory): title, URL, visit time and a matching snippet. Use for "that article about X I read last week" or "the page where I saw Y". Not a web search; only pages already seen.',
      input: z.object({
        query: z
          .string()
          .max(300)
          .describe(
            'Words to look for in the page title, URL or text. May be empty to list recent pages with since/site.',
          ),
        since: z
          .string()
          .max(40)
          .optional()
          .describe(
            'Only pages visited after this: an ISO date ("2026-11-30") or an age like "36h", "7d", "2w".',
          ),
        site: z
          .string()
          .max(253)
          .optional()
          .describe('Only pages on this site, e.g. "nytimes.com".'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_SEARCH_LIMIT)
          .optional()
          .describe(`Maximum results (default ${DEFAULT_RECALL_LIMIT}).`),
      }),
      annotations: { title: 'Recall pages seen', readOnlyHint: true },
      handler: async (args) => {
        const current = now()
        let since: number | undefined
        if (args.since) {
          const parsed = parseSince(args.since, current)
          if (parsed === null) {
            return errorResult(
              `Could not read since "${args.since}". Use an ISO date like 2026-11-30 or an age like 7d.`,
            )
          }
          since = parsed
        }
        if (args.site !== undefined) {
          const normalized = normalizeDomainEntry(args.site)
          if (!normalized || !toUrlHost(normalized)) {
            return errorResult(
              `Could not read site "${args.site}". Use a site name like nytimes.com.`,
            )
          }
        }
        const settings = await store.getSettings()
        const hits = await store.search({
          query: args.query,
          since,
          site: args.site,
          limit: args.limit ?? DEFAULT_RECALL_LIMIT,
          now: current,
        })
        if (hits.length === 0) {
          const note = settings.enabled
            ? 'No remembered page matches.'
            : 'Browsing memory is off, so pages are not being remembered. The user can turn it on in Settings > Memory.'
          return textResult(note, {
            enabled: settings.enabled,
            pages: [],
          })
        }
        const body = hits.map(formatHit).join('\n\n')
        return textResult(
          `${hits.length} remembered page${hits.length === 1 ? '' : 's'}:\n${wrapUntrusted(body, 'browsing-memory')}`,
          {
            enabled: settings.enabled,
            pages: hits.map((hit) => ({
              url: hit.url,
              title: hit.title,
              visitedAt: new Date(hit.visitedAt).toISOString(),
              visitCount: hit.visitCount,
              snippet: hit.snippet,
            })),
          },
        )
      },
    })
}
