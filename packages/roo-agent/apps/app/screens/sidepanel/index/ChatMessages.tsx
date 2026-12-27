import type { UIMessage } from 'ai'
import { RotateCcw } from 'lucide-react'
import { type FC, memo, useEffect, useRef } from 'react'
import type { StickToBottomContext } from 'use-stick-to-bottom'
import PandaFace from '@/assets/roo_panda_face.png'
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation'
import {
  Message,
  MessageContent,
  MessageResponse,
} from '@/components/ai-elements/message'
import type { ChatAction } from '@/lib/chat-actions/types'
import { cn } from '@/lib/utils'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { useMessageFocus } from '@/modules/chat/message-focus.hooks'
import {
  isAccessModeChangedMessage,
  isGoalContinuedMessage,
  isRunAbandonedMessage,
  isRunResumedMessage,
  isTriedAgainMessage,
  isTurnContinuedMessage,
  resumedRequestOf,
} from '@/modules/chat/run-resume'
import { useStayAtBottom } from '@/modules/chat/stay-at-bottom.hooks'
import { isUndeliveredSteerMessage } from '@/modules/chat/steer-display'
import { BranchedFromLink } from './BranchedFromLink'
import { ChatMessageActions } from './ChatMessageActions'
import { ConnectAppCard } from './ConnectAppCard'
import { getMessageSegments } from './getMessageSegments'
import { JtbdPopup } from './JtbdPopup'
import { UserMessageActions } from './MessageBranchActions'
import {
  LOCAL_FILE_MARKDOWN_COMPONENTS,
  MessagePreviews,
} from './MessagePreviews'
import { ScheduleSuggestionCard } from './ScheduleSuggestionCard'
import { SteerQueueBubbles } from './SteerQueueBubbles'
import { Thinking } from './Thinking'
import { ToolBatch } from './ToolBatch'
import { UserActionMessage } from './UserActionMessage'

export interface ChatMessagesProps {
  messages: UIMessage[]
  status: 'streaming' | 'submitted' | 'ready' | 'error'
  getActionForMessage?: (message: UIMessage) => ChatAction | undefined
  showJtbdPopup: boolean
  showDontShowAgain: boolean
  onTakeSurvey: (opts?: { dontShowAgain?: boolean }) => void
  onDismissJtbdPopup: (dontShowAgain: boolean) => void
}

export const ChatMessages: FC<ChatMessagesProps> = ({
  messages,
  status,
  getActionForMessage,
  showJtbdPopup,
  showDontShowAgain,
  onTakeSurvey,
  onDismissJtbdPopup,
}) => {
  const isStreaming = status === 'streaming' || status === 'submitted'
  const { conversationId, ownSends } = useChatSessionContext()
  // A search hit or "Branched from" link may ask to scroll to a message.
  const focusedMessageId = useMessageFocus(conversationId, messages)

  // Someone reading further up who sends a message is taken down to it, and
  // the transcript follows the reply again until they scroll up.
  const scrollRef = useRef<StickToBottomContext>(null)
  // A transcript that has just mounted opens at the bottom by itself.
  const handledSendsRef = useRef(ownSends)
  useEffect(() => {
    if (handledSendsRef.current === ownSends) return
    handledSendsRef.current = ownSends
    // The message may not be rendered yet. That is fine: this also makes the
    // transcript follow whatever is added below, the message included.
    void scrollRef.current?.scrollToBottom()
  }, [ownSends])
  useStayAtBottom(scrollRef)

  return (
    <>
      <Conversation className="ph-mask" contextRef={scrollRef}>
        <ConversationContent>
          <BranchedFromLink />
          {messages.map((message, messageIndex) => {
            const isLastMessage = messageIndex === messages.length - 1
            return (
              <ChatMessage
                key={message.id}
                message={message}
                action={getActionForMessage?.(message)}
                isLastMessage={isLastMessage}
                isStreaming={isLastMessage && isStreaming}
                isFocused={focusedMessageId === message.id}
              />
            )
          })}
          <SteerQueueBubbles />
          {showJtbdPopup && (
            <JtbdPopup
              onTakeSurvey={onTakeSurvey}
              onDismiss={onDismissJtbdPopup}
              showDontShowAgain={showDontShowAgain}
            />
          )}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      {isStreaming && (
        <div className="flex animate-fadeInUp gap-2 px-3">
          <img
            src={PandaFace}
            alt="Roo"
            className="h-7 w-7 shrink-0 object-contain"
            draggable={false}
          />
          <div className="flex items-center gap-1 rounded-xl rounded-tl-none border border-border/50 bg-card px-3 py-2.5 shadow-sm">
            <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--accent-orange)] [animation-delay:-0.3s]" />
            <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--accent-orange)] [animation-delay:-0.15s]" />
            <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--accent-orange)]" />
          </div>
        </div>
      )}
      <div />
    </>
  )
}

/** Roo's panda and name above each of its replies. */
const RooReplyMark: FC = () => (
  <span className="flex items-center gap-1.5 font-semibold text-[12px] text-foreground/80">
    <img
      src={PandaFace}
      alt=""
      className="h-5 w-5 object-contain"
      draggable={false}
    />
    Roo
  </span>
)

interface ChatMessageProps {
  message: UIMessage
  action?: ChatAction
  isLastMessage: boolean
  /** This message is still being written; always false for earlier ones. */
  isStreaming: boolean
  isFocused: boolean
}

/**
 * One message of the transcript. Memoized, because a typed letter and every
 * piece of a reply render the list again: the finished messages must not be
 * redrawn with it. So nothing in here may read `useChatSessionContext`, which
 * changes just as often; see `useLatestChatSession`.
 */
const ChatMessage: FC<ChatMessageProps> = memo(function ChatMessage({
  message,
  action,
  isLastMessage,
  isStreaming,
  isFocused,
}) {
  if (isAccessModeChangedMessage(message)) return null
  if (isGoalContinuedMessage(message)) return null
  // The server's note that resumed this run after a restart is
  // shown as a notice, not as a message the user typed. A run cut
  // off before its first saved step lost the user's message, so the
  // request the note carries is shown as that message.
  if (isRunResumedMessage(message)) {
    const request = resumedRequestOf(message)
    return (
      <>
        {request && (
          <Message from="user">
            <MessageContent>
              <MessageResponse
                components={LOCAL_FILE_MARKDOWN_COMPONENTS}
                preserveLineBreaks
              >
                {request}
              </MessageResponse>
            </MessageContent>
          </Message>
        )}
        <div
          data-message-id={message.id}
          className="flex items-center justify-center gap-1.5 py-1 text-[11px] text-muted-foreground"
        >
          <RotateCcw className="h-3 w-3" />
          Resumed after Roo restarted. The agent re-checks the page before it
          continues.
        </div>
      </>
    )
  }
  // Likewise the server's note that continued a turn after a
  // temporary model provider error, or after Try again.
  if (isTurnContinuedMessage(message)) {
    return (
      <div
        data-message-id={message.id}
        className="flex items-center justify-center gap-1.5 py-1 text-[11px] text-muted-foreground"
      >
        <RotateCcw className="h-3 w-3" />
        {isTriedAgainMessage(message)
          ? 'Continued from where it stopped.'
          : 'Continued after a temporary model provider error.'}
      </div>
    )
  }
  const segments = getMessageSegments(message, isLastMessage, isStreaming)
  const toolBatches = segments.filter((s) => s.type === 'tool-batch')
  const lastToolBatchKey = toolBatches[toolBatches.length - 1]?.key
  const lastSegmentKey = segments[segments.length - 1]?.key

  const messageText = segments
    ?.filter((each) => each.type === 'text')
    ?.map((each) => each.text)
    ?.join('\n\n')

  // Previews wait for a streaming message to settle, so a path the
  // agent is still typing does not fetch a half-written name.
  const showPreviews = !isStreaming

  return (
    <>
      <Message
        from={message.role}
        data-message-id={message.id}
        className={cn(
          'scroll-mt-4 rounded-lg transition-shadow duration-700',
          isFocused &&
            'ring-2 ring-[var(--accent-orange)]/50 ring-offset-2 ring-offset-background',
        )}
      >
        {message.role === 'assistant' && <RooReplyMark />}
        <MessageContent>
          {action ? (
            <UserActionMessage action={action} />
          ) : (
            segments.map((segment) => {
              switch (segment.type) {
                case 'text':
                  return (
                    <MessageResponse
                      key={segment.key}
                      components={LOCAL_FILE_MARKDOWN_COMPONENTS}
                      isStreaming={
                        isStreaming &&
                        message.role === 'assistant' &&
                        lastSegmentKey === segment.key
                      }
                      preserveLineBreaks={message.role === 'user'}
                    >
                      {segment.text}
                    </MessageResponse>
                  )
                case 'reasoning':
                  return (
                    <Thinking
                      key={segment.key}
                      text={segment.text}
                      isStreaming={segment.isStreaming}
                    />
                  )
                case 'tool-batch':
                  return (
                    <ToolBatch
                      key={segment.key}
                      tools={segment.tools}
                      isLastBatch={segment.key === lastToolBatchKey}
                      isLastMessage={isLastMessage}
                      isStreaming={isStreaming}
                    />
                  )
                case 'nudge':
                  return segment.nudgeType === 'schedule_suggestion' ? (
                    <ScheduleSuggestionCard
                      key={segment.key}
                      data={segment.data}
                      isLastMessage={isLastMessage}
                    />
                  ) : (
                    <ConnectAppCard
                      key={segment.key}
                      data={segment.data}
                      isLastMessage={isLastMessage}
                    />
                  )
                default:
                  return null
              }
            })
          )}
        </MessageContent>
        {showPreviews && !action && (
          <MessagePreviews message={message} text={messageText} />
        )}
        {isUndeliveredSteerMessage(message) && (
          <span className="self-end text-[11px] text-muted-foreground">
            Not delivered: the run stopped before the agent read it
          </span>
        )}
        {isRunAbandonedMessage(message) && (
          <span className="text-[11px] text-muted-foreground">
            Interrupted by a restart and not resumed
          </span>
        )}
        {message.role === 'user' && action?.type !== 'ai-tab' && (
          <UserMessageActions message={message} />
        )}
      </Message>
      {message.role === 'assistant' && !isStreaming ? (
        <ChatMessageActions
          message={message}
          messageId={message.id}
          messageText={messageText}
        />
      ) : null}
    </>
  )
})
