import type { UIMessage } from 'ai'
import { partsOf } from '@/modules/chat/message-parts'
import type { SidepanelChatTarget } from '@/modules/chat/sidepanel-chat-targets'
import type {
  GroupedConversations,
  HistoryConversation,
  TimeGroup,
} from './types'

export const TIME_GROUP_LABELS: Record<TimeGroup, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  earlier: 'Earlier',
}

const getTimeGroup = (timestamp: number, now: Date): TimeGroup => {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  if (timestamp >= today.getTime()) return 'today'
  if (timestamp >= yesterday.getTime()) return 'yesterday'
  return 'earlier'
}

export const extractLastUserMessage = (messages: UIMessage[]): string => {
  const userMessages = messages.filter((m) => m.role === 'user')
  const lastUserMessage = userMessages[userMessages.length - 1]

  if (!lastUserMessage) return 'New conversation'

  const textParts = partsOf(lastUserMessage).filter((p) => p.type === 'text')
  const text = textParts.map((p) => (p as { text: string }).text).join(' ')

  return text || 'New conversation'
}

export const groupConversations = (
  conversations: HistoryConversation[],
  now: Date = new Date(),
): GroupedConversations => {
  const groups: GroupedConversations = {
    today: [],
    yesterday: [],
    earlier: [],
  }

  for (const conversation of conversations) {
    const group = getTimeGroup(conversation.lastMessagedAt, now)
    groups[group].push(conversation)
  }

  return groups
}

/**
 * The name to show for the target a conversation runs on.
 *
 * ACP conversations name their agent in `agentId`; LLM conversations name their
 * provider in `providerId`. Either may carry a pinned `modelId`, which is worth
 * showing because one provider can host many models.
 */
export const conversationPinnedLabel = (
  conversation: { agentId?: string; providerId?: string; modelId?: string },
  targets: SidepanelChatTarget[],
): string | undefined => {
  const agentTarget = conversation.agentId
    ? targets.find(
        (entry) => entry.kind === 'acp' && entry.id === conversation.agentId,
      )
    : undefined
  const target = conversation.agentId
    ? agentTarget
    : conversation.providerId
      ? targets.find(
          (entry) =>
            entry.kind === 'llm' && entry.id === conversation.providerId,
        )
      : undefined
  if (!target) return undefined
  // A legacy row that has both names the old provider/model of a browser chat
  // that was later continued on an agent; the agent's model is not that one.
  const modelId =
    agentTarget && conversation.providerId ? undefined : conversation.modelId
  return modelId ? `${target.name} · ${modelId}` : target.name
}
