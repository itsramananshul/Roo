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
 * Site recipes: element-level browser steps that finished an ordinary chat's
 * request on one site, kept so a later, similar request on the same site can
 * replay them (see lib/action-cache/site-recipes.ts). The steps themselves
 * live in action_cache_entries under the scope `site:<id>`; this row says
 * which site and which kind of request they belong to, and how replays went.
 *
 * `request_key` is the request's normalized keywords (lower-case, sorted,
 * no stop words, no secrets); the request text itself is never stored.
 */
export const siteRecipes = sqliteTable(
  'site_recipes',
  {
    id: text('id').primaryKey(),
    /** `https://example.com`: the origin every step ran on. */
    origin: text('origin').notNull(),
    requestKey: text('request_key').notNull(),
    /** Short human-readable step list, e.g. `Click button "Search" → …`. */
    summary: text('summary').notNull(),
    stepCount: integer('step_count').notNull(),
    successCount: integer('success_count').notNull().default(0),
    failureCount: integer('failure_count').notNull().default(0),
    /** Failed replays in a row; a recipe that keeps failing is not offered. */
    failureStreak: integer('failure_streak').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (table) => [
    uniqueIndex('site_recipes_origin_key_idx').on(
      table.origin,
      table.requestKey,
    ),
    index('site_recipes_origin_idx').on(table.origin),
  ],
)

export type SiteRecipeRow = InferSelectModel<typeof siteRecipes>
export type NewSiteRecipeRow = InferInsertModel<typeof siteRecipes>
