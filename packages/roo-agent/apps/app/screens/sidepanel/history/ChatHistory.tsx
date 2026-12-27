import { type FC, useMemo } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { useRunningConversations } from '@/modules/chat/conversation-runs.hooks'
import { useChatTargetSelection } from '@/modules/chat/use-chat-target-selection'
import {
  useDeleteServerConversation,
  useServerConversations,
} from '@/modules/conversations/conversations.hooks'
import { ConversationList } from './components/ConversationList'
import type { HistoryConversation } from './components/types'
import { conversationPinnedLabel, groupConversations } from './components/utils'

/**
 * Another tab or the phone can add or finish a chat while History is open.
 * Matches the sidebar list; React Query pauses polling while the page is hidden.
 */
const HISTORY_REFRESH_MS = 5_000

/**
 * Conversations stored on this machine.
 *
 * This used to be the union of two lists, the local server's and the account's,
 * with the local one first. The account half is gone along with sign-in, so
 * there is one source again and no deduplication to do between them.
 */
export const ChatHistory: FC = () => {
  const {
    data: serverConversations = [],
    isPending,
    isError,
  } = useServerConversations(true, HISTORY_REFRESH_MS)
  const { data: runningConversationIds = [] } = useRunningConversations()
  const { chatTargets } = useChatTargetSelection()
  const {
    conversationId: activeConversationId,
    openConversation,
    leaveDeletedConversation,
    resetConversation,
  } = useChatSessionContext()
  const navigate = useNavigate()

  const deleteConversation = useDeleteServerConversation({
    onDeleted: leaveDeletedConversation,
    onFailed: () => toast.error('Couldn’t delete this conversation.'),
  })

  const conversations = useMemo<HistoryConversation[]>(
    () =>
      serverConversations.map((conversation) => ({
        id: conversation.id,
        lastMessagedAt: conversation.lastMessagedAt,
        lastUserMessage: conversation.lastUserMessage,
        pinnedLabel: conversationPinnedLabel(conversation, chatTargets),
        isRunning: runningConversationIds.includes(conversation.id),
      })),
    [serverConversations, runningConversationIds, chatTargets],
  )

  const groupedConversations = useMemo(
    () => groupConversations(conversations),
    [conversations],
  )

  return (
    <main className="mt-4 flex h-full flex-1 flex-col overflow-y-auto">
      <ConversationList
        groupedConversations={groupedConversations}
        activeConversationId={activeConversationId}
        onDelete={(id) => deleteConversation.mutate(id)}
        onOpen={(id) => openConversation(id)}
        onStartNew={() => {
          resetConversation()
          navigate('/')
        }}
        // While loading, or when the server can't be reached, the list is
        // empty too: saying there are no conversations then is wrong.
        emptyMessage={
          isError
            ? 'Couldn’t load history.'
            : isPending
              ? 'Loading conversations…'
              : 'No conversations on this device yet'
        }
      />
    </main>
  )
}
