/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Whose messages are whose in a saved conversation.
 *
 * A conversation can be continued on another agent. The user keeps one chat,
 * but an agent is only sent its own part of it: the steps of a CLI agent, for
 * example, name tools and ids that a model provider rejects. The row belongs
 * to the agent that saved it last; messages of the others carry a mark.
 */

import type { UIMessage } from 'ai'
import type { ConversationDetail } from '../../lib/conversations/conversation-store'

type SavedConversation = Pick<
  ConversationDetail,
  'messages' | 'targetType' | 'agentId'
>

/** All model providers share one history; each CLI agent has its own. */
export function historyOwner(
  targetType: ConversationDetail['targetType'],
  agentId?: string,
): string {
  return targetType === 'browseros' ? targetType : (agentId ?? targetType)
}

/** The agent a marked message belongs to. */
export function savedBy(message: UIMessage): string | undefined {
  return (message.metadata as { savedBy?: string } | null | undefined)?.savedBy
}

/** The saved messages, each marked with the agent it belongs to. */
export function withSavedBy(stored: SavedConversation): UIMessage[] {
  const owner = historyOwner(stored.targetType, stored.agentId)
  return stored.messages.map((message) =>
    savedBy(message)
      ? message
      : {
          ...message,
          metadata: { ...(message.metadata as object), savedBy: owner },
        },
  )
}

/** A message that another agent takes over as its own. */
export function withoutSavedBy(message: UIMessage): UIMessage {
  const { savedBy: _owner, ...metadata } = (message.metadata ?? {}) as {
    savedBy?: string
  }
  return { ...message, metadata }
}

/** The saved messages of one agent. */
export function ownMessages(
  stored: SavedConversation,
  owner: string,
): UIMessage[] {
  const rowOwner = historyOwner(stored.targetType, stored.agentId)
  return stored.messages.filter(
    (message) => (savedBy(message) ?? rowOwner) === owner,
  )
}
