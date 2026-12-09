import { useQuery } from '@tanstack/react-query'
import { GitBranch } from 'lucide-react'
import type { FC } from 'react'
import { CHAT_PLATFORM_QUERY_KEYS } from '@/modules/chat/chat-platform-queries'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { fetchBranchOrigin } from '@/modules/chat/conversation-branch'

/**
 * "Branched from …" above a forked conversation, linking back to the source
 * and the message it was branched at. Renders nothing for an ordinary or not
 * yet saved conversation, or when the source has since been deleted.
 */
export const BranchedFromLink: FC = () => {
  const { conversationId, openConversation } = useChatSessionContext()
  // One metadata request per conversation (the list carries lineage and
  // titles), not two downloads of full stored conversations.
  const { data: origin } = useQuery({
    queryKey: CHAT_PLATFORM_QUERY_KEYS.conversation(conversationId),
    queryFn: () => fetchBranchOrigin(conversationId),
    staleTime: 60_000,
  })

  if (!origin) return null
  const { sourceId } = origin
  const label = origin.sourceTitle?.trim() || 'another conversation'

  return (
    <button
      type="button"
      onClick={() =>
        openConversation(sourceId, {
          focusMessageId: origin.forkedFromMessageId,
        })
      }
      className="flex max-w-full cursor-pointer items-center gap-1.5 self-center rounded-full border border-border/60 px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      title="Open the conversation this branch came from"
    >
      <GitBranch className="h-3 w-3 shrink-0" />
      <span className="truncate">Branched from “{label}”</span>
    </button>
  )
}
