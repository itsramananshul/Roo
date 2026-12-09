/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * The latest agent run of each conversation, kept so a run that was still
 * going when the server or browser stopped can be picked up again on the next
 * start (api/services/run-recovery.ts).
 *
 * One row per conversation: a new run replaces the row. Only persisted,
 * non-scheduled conversations get one, because a resumed run needs the
 * conversation's saved history.
 *
 * `request_json` is the chat request with credentials, attachments and
 * client-supplied history removed; a native run's provider credentials are
 * read again from the provider table when it resumes.
 */
export const conversationRunStates = sqliteTable(
  'conversation_run_states',
  {
    conversationId: text('conversation_id').primaryKey(),
    runId: text('run_id').notNull(),
    /** `native` (the built-in agent) or `acp` (an external coding agent). */
    mode: text('mode', { enum: ['native', 'acp'] }).notNull(),
    /**
     * `running` until the run settles. `abandoned` marks a run that was
     * interrupted by a restart and not resumed (too old, resumed too often,
     * or its provider is gone).
     */
    status: text('status', {
      enum: ['running', 'completed', 'aborted', 'failed', 'abandoned'],
    }).notNull(),
    /** What the user asked for when the run started. */
    userRequest: text('user_request').notNull(),
    requestJson: text('request_json').notNull(),
    /** Automatic resumes after a restart; bounded so a crash loop ends. */
    resumeCount: integer('resume_count').notNull().default(0),
    abandonedReason: text('abandoned_reason'),
    /** When the user's run first started; kept across resumes. */
    startedAt: integer('started_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('conversation_run_states_status_idx').on(table.status)],
)

export type ConversationRunStateRow = InferSelectModel<
  typeof conversationRunStates
>
export type NewConversationRunStateRow = InferInsertModel<
  typeof conversationRunStates
>
