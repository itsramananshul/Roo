/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * "Watch this page and tell me what changed."
 *
 * A watch is checked deterministically (no model call): the page text, or the
 * text under `selector`, is compared with the previous check and a line diff
 * is stored when it differs. `lastContent` is capped by the store so one huge
 * page cannot bloat the database.
 */
export const pageWatches = sqliteTable(
  'page_watches',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    selector: text('selector'),
    intervalMinutes: integer('interval_minutes').notNull().default(60),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    notify: integer('notify', { mode: 'boolean' }).notNull().default(true),
    lastCheckedAt: integer('last_checked_at'),
    lastChangedAt: integer('last_changed_at'),
    lastContentHash: text('last_content_hash'),
    lastContent: text('last_content'),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('page_watches_enabled_idx').on(table.enabled)],
)

/** One check of a watch. Only checks that changed, or failed, carry a diff/error. */
export const pageWatchChecks = sqliteTable(
  'page_watch_checks',
  {
    id: text('id').primaryKey(),
    watchId: text('watch_id')
      .notNull()
      .references(() => pageWatches.id, { onDelete: 'cascade' }),
    checkedAt: integer('checked_at').notNull(),
    changed: integer('changed', { mode: 'boolean' }).notNull(),
    contentHash: text('content_hash'),
    diff: text('diff'),
    error: text('error'),
  },
  (table) => [
    index('page_watch_checks_watch_id_idx').on(table.watchId),
    index('page_watch_checks_checked_at_idx').on(table.checkedAt),
  ],
)

export type PageWatchRow = InferSelectModel<typeof pageWatches>
export type NewPageWatchRow = InferInsertModel<typeof pageWatches>
export type PageWatchCheckRow = InferSelectModel<typeof pageWatchChecks>
