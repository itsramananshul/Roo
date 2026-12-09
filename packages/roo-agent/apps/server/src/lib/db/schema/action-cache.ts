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
 * The deterministic action cache: one row per replayable step of a playbook
 * or scheduled task, so a repeat run can click through the same steps
 * without asking a model (see lib/action-cache).
 *
 * `scope` names what the steps belong to (`playbook:<id>` or
 * `schedule:<hash of the task text>`); `scope_version` stamps the playbook
 * text the steps were recorded against, so editing the playbook invalidates
 * them. `action` is the JSON CachedAction (kind, locator bundle, value);
 * values typed into password, code or card fields are never stored.
 */
export const actionCacheEntries = sqliteTable(
  'action_cache_entries',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    scopeVersion: text('scope_version').notNull().default(''),
    stepIndex: integer('step_index').notNull(),
    /** sha256 of scope, step, kind, target identity and URL shape; never the model. */
    cacheKey: text('cache_key').notNull(),
    /** Human-readable step, e.g. `Click button "Save"`. */
    instruction: text('instruction').notNull(),
    action: text('action').notNull(),
    urlPattern: text('url_pattern').notNull().default(''),
    hitCount: integer('hit_count').notNull().default(0),
    healCount: integer('heal_count').notNull().default(0),
    /** 'model' when recorded, then 'hit' or 'healed' after the last replay. */
    lastStatus: text('last_status', { enum: ['model', 'hit', 'healed'] })
      .notNull()
      .default('model'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('action_cache_scope_step_idx').on(table.scope, table.stepIndex),
    index('action_cache_key_idx').on(table.cacheKey),
  ],
)

export type ActionCacheRow = InferSelectModel<typeof actionCacheEntries>
export type NewActionCacheRow = InferInsertModel<typeof actionCacheEntries>
