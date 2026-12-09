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
 * Reusable procedures the agent can replay by name.
 *
 * `skill` rows are whole tasks ("file my weekly expense report"), recorded
 * from a run or written by the agent. `site` rows are standing knowledge about
 * one site ("on example.com the search box is the magnifier, results load
 * lazily"), keyed by `domain` and offered to the agent whenever it is on that
 * site. Both are plain Markdown steps so the user can read and edit them.
 */
export const playbooks = sqliteTable(
  'playbooks',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['skill', 'site'] })
      .notNull()
      .default('skill'),
    /** Registrable host the playbook applies to, lowercased. Site rows only. */
    domain: text('domain'),
    description: text('description').notNull().default(''),
    /** Markdown instructions the agent follows. */
    steps: text('steps').notNull(),
    /** Conversation the playbook was recorded from, if any. */
    sourceConversationId: text('source_conversation_id'),
    useCount: integer('use_count').notNull().default(0),
    lastUsedAt: integer('last_used_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('playbooks_kind_name_idx').on(table.kind, table.name),
    index('playbooks_domain_idx').on(table.domain),
  ],
)

export type PlaybookRow = InferSelectModel<typeof playbooks>
export type NewPlaybookRow = InferInsertModel<typeof playbooks>
