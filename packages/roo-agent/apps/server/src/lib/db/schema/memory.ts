/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * What the assistant has learned about this user.
 *
 * Notes are deliberately plain rows rather than vectors: the whole point is
 * that the user can inspect, search and delete them, and that retrieval works
 * with no network or embedding service. The FTS5 tables added in migration
 * 0016 index `text`, and the store keeps them in sync with triggers.
 */
export const memoryNotes = sqliteTable(
  'memory_notes',
  {
    id: text('id').primaryKey(),
    text: text('text').notNull(),
    /**
     * `fact` covers durable statements about the user or their work,
     * `preference` standing tastes and defaults, `project` ongoing work, and
     * `instruction` a way the user wants the assistant to behave,
     * `site_rule` a standing rule for one site (see `scope`), and `person`
     * someone the user works with.
     */
    kind: text('kind', {
      enum: [
        'fact',
        'preference',
        'project',
        'instruction',
        'site_rule',
        'person',
      ],
    })
      .notNull()
      .default('fact'),
    /** Whether the turn extractor produced this or the user typed it. */
    source: text('source', { enum: ['auto', 'explicit'] })
      .notNull()
      .default('auto'),
    /** Which conversation taught it, so every note keeps its provenance. */
    conversationId: text('conversation_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    useCount: integer('use_count').notNull().default(0),
    /** Pinned notes are injected into every turn, not only keyword matches. */
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    /**
     * Narrows where a note applies. For `site_rule` it is the lowercased host
     * ("github.com"), and the note is injected only while the agent works on
     * that site. Null means the note applies everywhere.
     */
    scope: text('scope'),
  },
  (table) => [
    index('memory_notes_updated_at_idx').on(table.updatedAt),
    index('memory_notes_conversation_id_idx').on(table.conversationId),
  ],
)

/**
 * One rolling summary per conversation. Summaries let a later turn recall what
 * an earlier conversation was about even when no single note was extracted,
 * and they are searchable through FTS the same way notes are.
 */
export const conversationSummaries = sqliteTable(
  'conversation_summaries',
  {
    conversationId: text('conversation_id').primaryKey(),
    summary: text('summary').notNull(),
    topics: text('topics', { mode: 'json' }).$type<string[]>().notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('conversation_summaries_updated_at_idx').on(table.updatedAt),
  ],
)

/**
 * Memory settings are independent of chat settings: turning memory off never
 * touches providers, modes or history of the conversation itself. A single row
 * keyed `default` keeps the read path a primary-key lookup.
 */
export const memorySettings = sqliteTable('memory_settings', {
  id: text('id').primaryKey(),
  notesEnabled: integer('notes_enabled', { mode: 'boolean' })
    .notNull()
    .default(true),
  historyEnabled: integer('history_enabled', { mode: 'boolean' })
    .notNull()
    .default(true),
  updatedAt: integer('updated_at').notNull(),
})

export type MemoryNoteRow = InferSelectModel<typeof memoryNotes>
export type NewMemoryNoteRow = InferInsertModel<typeof memoryNotes>
export type ConversationSummaryRow = InferSelectModel<
  typeof conversationSummaries
>
export type MemorySettingsRow = InferSelectModel<typeof memorySettings>
