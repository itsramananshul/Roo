/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * The agent run of each conversation that is going right now, kept so a run
 * that was still going when the server or browser stopped can be picked up
 * again on the next start (api/services/run-recovery.ts).
 *
 * One row per conversation: a new run replaces the row, and a run that
 * settles (completed, stopped, failed) or is abandoned deletes it, as does
 * deleting the conversation. Only persisted, non-scheduled conversations get
 * one, because a resumed run needs the conversation's saved history.
 *
 * `request_json` holds exactly (see sanitizeRunRequest):
 *   - the chat request's non-secret fields: conversation id, the message
 *     that started the run, target, provider type and settings (stored
 *     provider id, model, base URL, Azure resource name, Bedrock region,
 *     reasoning options), access mode, origin, the memory and persistence
 *     switches, working directory, declined apps, model capability flags,
 *     and the user's custom system prompt (kept so the agent behaves the
 *     same after a resume);
 *   - a browser context without page text, tab lists or custom MCP server
 *     addresses: the window id, the active tab's id, URL and title, and the
 *     names of the enabled managed MCP servers;
 *   - `customMcpServerNames`: only the names of the run's custom MCP servers
 *     (their URLs often carry a token and are never stored);
 *   - `runProgress`: whether the conversation was saved during the run, and
 *     the id and URL of each tab the run owned at its last step.
 * It never holds credentials (API key, AWS keys, session token; a native
 * run's provider credentials are read again from the provider table when it
 * resumes), request headers, attachments, selected text, a goal change or
 * client-supplied history.
 */
export const conversationRunStates = sqliteTable(
  'conversation_run_states',
  {
    conversationId: text('conversation_id').primaryKey(),
    runId: text('run_id').notNull(),
    /** `native` (the built-in agent) or `acp` (an external coding agent). */
    mode: text('mode', { enum: ['native', 'acp'] }).notNull(),
    /**
     * Always `running`: a settled or abandoned run deletes its row. The other
     * values only appear in rows from before that, removed on startup.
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
