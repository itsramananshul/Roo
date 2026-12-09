/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * A standing objective set with `/goal`.
 *
 * One row per conversation. `active` means the run loop must keep going until a
 * goal tool reports `complete` or `blocked`; the terminal states exist so a
 * finished goal survives a restart without silently resuming.
 */
export const conversationGoals = sqliteTable('conversation_goals', {
  conversationId: text('conversation_id').primaryKey(),
  goalText: text('goal_text').notNull(),
  status: text('status', {
    enum: ['active', 'paused', 'complete', 'blocked'],
  })
    .notNull()
    .default('active'),
  /** What the agent said when it completed or was blocked. */
  message: text('message'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export type ConversationGoalRow = InferSelectModel<typeof conversationGoals>
export type NewConversationGoalRow = InferInsertModel<typeof conversationGoals>
