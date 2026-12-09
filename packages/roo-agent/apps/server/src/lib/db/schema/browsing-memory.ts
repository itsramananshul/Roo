/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

/**
 * Browsing memory: the readable text of pages the user visited in Roo, kept
 * only when the user turned the feature on (it is off by default).
 *
 * One row per URL; a revisit refreshes the text and `visitedAt` rather than
 * adding a row, so the index grows with distinct pages, not page loads. The
 * FTS5 table `browsing_pages_fts` (migration 0020) indexes title, url and
 * content, and triggers keep it in sync, the same way 0016 indexes memory
 * notes. Rows older than the retention window are purged by the store.
 */
export const browsingPages = sqliteTable(
  'browsing_pages',
  {
    id: text('id').primaryKey(),
    url: text('url').notNull(),
    /** Lowercased hostname, for per-site filters and deletes. */
    host: text('host').notNull(),
    title: text('title').notNull().default(''),
    /** Main text of the page as markdown, capped by the store. */
    content: text('content').notNull(),
    /** The most recent visit; retention is measured from it. */
    visitedAt: integer('visited_at').notNull(),
    visitCount: integer('visit_count').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('browsing_pages_url_unique').on(table.url),
    index('browsing_pages_visited_at_idx').on(table.visitedAt),
    index('browsing_pages_host_idx').on(table.host),
  ],
)

/**
 * The single settings row (id `default`). A missing row means the defaults
 * in DEFAULT_BROWSING_MEMORY_SETTINGS: capture on, 90-day retention, and the shipped exclusion list, which the
 * user may edit freely once the row exists.
 */
export const browsingMemorySettings = sqliteTable('browsing_memory_settings', {
  id: text('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  retentionDays: integer('retention_days').notNull().default(90),
  /** Domain suffixes never indexed, e.g. "gov" or "chase.com". */
  excludedDomains: text('excluded_domains', { mode: 'json' })
    .$type<string[]>()
    .notNull(),
  /** Hosts the user paused from the side panel. */
  pausedHosts: text('paused_hosts', { mode: 'json' })
    .$type<string[]>()
    .notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export type BrowsingPageRow = InferSelectModel<typeof browsingPages>
export type NewBrowsingPageRow = InferInsertModel<typeof browsingPages>
export type BrowsingMemorySettingsRow = InferSelectModel<
  typeof browsingMemorySettings
>
