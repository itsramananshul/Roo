/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'
import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'
import {
  customType,
  index,
  integer,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core'
import { readStoredMessages } from '../damaged/stored-messages'

/** A JSON text, read in a way that survives damage inside it. */
const storedMessages = customType<{ data: UIMessage[]; driverData: string }>({
  dataType: () => 'text',
  toDriver: (messages) => JSON.stringify(messages),
  fromDriver: readStoredMessages,
})

export const conversations = sqliteTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    messages: storedMessages('messages').notNull(),
    lastUserMessage: text('last_user_message'),
    origin: text('origin'),
    targetType: text('target_type', {
      enum: ['browseros', 'claude', 'codex', 'custom'],
    }).notNull(),
    agentId: text('agent_id'),
    /**
     * The target and model this conversation is pinned to. Written when the
     * conversation is created from a turn, so reopening it resumes on the same
     * agent/model instead of whatever is currently selected globally. Null on
     * legacy rows and on turns that named no target.
     */
    providerId: text('provider_id'),
    modelId: text('model_id'),
    pinnedAt: integer('pinned_at'),
    /**
     * How much the agent may do in this conversation (ChatAccessMode). Null on
     * rows from before it was saved; readers must not take that as full access
     * for someone who has picked a narrower mode.
     */
    accessMode: text('access_mode'),
    /** Set when this conversation was branched from another one. */
    forkedFromConversationId: text('forked_from_conversation_id'),
    forkedFromMessageId: text('forked_from_message_id'),
    lastMessagedAt: integer('last_messaged_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('conversations_last_messaged_at_idx').on(table.lastMessagedAt),
  ],
)

export type ConversationRow = InferSelectModel<typeof conversations>
export type NewConversationRow = InferInsertModel<typeof conversations>
