import { Loader2, MessageSquare } from 'lucide-react'
import { type FC, useEffect, useRef } from 'react'
import { Link } from 'react-router'
import { ConversationGroup } from './ConversationGroup'
import type { GroupedConversations } from './types'
import { TIME_GROUP_LABELS } from './utils'

export interface ConversationListProps {
  groupedConversations: GroupedConversations
  activeConversationId: string
  onDelete?: (id: string) => void
  /** Opens a conversation in this view; without it the link navigates. */
  onOpen?: (id: string) => void
  /** Starts a fresh chat from the empty state instead of revisiting the open one. */
  onStartNew?: () => void
  hasNextPage?: boolean
  isFetchingNextPage?: boolean
  onLoadMore?: () => void
  isRefreshing?: boolean
  /**
   * Shown when this list has nothing in it. History can render two lists now,
   * so the wording has to say which store is empty.
   */
  emptyMessage?: string
}

export const ConversationList: FC<ConversationListProps> = ({
  groupedConversations,
  activeConversationId,
  onDelete,
  onOpen,
  onStartNew,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  isRefreshing,
  emptyMessage = 'No conversations yet',
}) => {
  const loadMoreRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasNextPage || !onLoadMore) return

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && !isFetchingNextPage) {
          onLoadMore()
        }
      },
      { threshold: 0.1 },
    )

    const currentRef = loadMoreRef.current
    if (currentRef) {
      observer.observe(currentRef)
    }

    return () => {
      if (currentRef) {
        observer.unobserve(currentRef)
      }
    }
  }, [hasNextPage, isFetchingNextPage, onLoadMore])

  const hasConversations =
    groupedConversations.today.length > 0 ||
    groupedConversations.thisWeek.length > 0 ||
    groupedConversations.thisMonth.length > 0 ||
    groupedConversations.older.length > 0

  return (
    <div className="w-full p-3">
      {isRefreshing && (
        <div className="flex items-center justify-center gap-2 pb-3 text-muted-foreground text-xs">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>Fetching latest conversations</span>
        </div>
      )}
      {!hasConversations ? (
        <div className="flex flex-col items-center justify-center py-12 text-center">
          <MessageSquare className="mb-3 h-10 w-10 text-muted-foreground/50" />
          <p className="text-muted-foreground text-sm">{emptyMessage}</p>
          {onStartNew ? (
            <button
              type="button"
              onClick={onStartNew}
              className="mt-2 cursor-pointer text-primary text-sm hover:underline"
            >
              Start a new chat
            </button>
          ) : (
            <Link to="/" className="mt-2 text-primary text-sm hover:underline">
              Start a new chat
            </Link>
          )}
        </div>
      ) : (
        <>
          <ConversationGroup
            label={TIME_GROUP_LABELS.today}
            conversations={groupedConversations.today}
            onDelete={onDelete}
            onOpen={onOpen}
            activeConversationId={activeConversationId}
          />
          <ConversationGroup
            label={TIME_GROUP_LABELS.thisWeek}
            conversations={groupedConversations.thisWeek}
            onDelete={onDelete}
            onOpen={onOpen}
            activeConversationId={activeConversationId}
          />
          <ConversationGroup
            label={TIME_GROUP_LABELS.thisMonth}
            conversations={groupedConversations.thisMonth}
            onDelete={onDelete}
            onOpen={onOpen}
            activeConversationId={activeConversationId}
          />
          <ConversationGroup
            label={TIME_GROUP_LABELS.older}
            conversations={groupedConversations.older}
            onDelete={onDelete}
            onOpen={onOpen}
            activeConversationId={activeConversationId}
          />

          {hasNextPage && (
            <div
              ref={loadMoreRef}
              className="flex items-center justify-center py-4"
            >
              {isFetchingNextPage && (
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
