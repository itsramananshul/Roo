import type { UIMessage } from 'ai'
import { RotateCcw } from 'lucide-react'
import type { FC } from 'react'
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
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from '@/components/ai-elements/reasoning'
import type { ChatAction } from '@/lib/chat-actions/types'
import { browserLookStorage } from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { cn } from '@/lib/utils'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { useMessageFocus } from '@/modules/chat/message-focus.hooks'
import {
  isRunAbandonedMessage,
  isRunResumedMessage,
  isTurnContinuedMessage,
  resumedRequestOf,
} from '@/modules/chat/run-resume'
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
import { ToolBatch } from './ToolBatch'
import { UserActionContext, UserActionMessage } from './UserActionMessage'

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
  const [look] = useStoredValue(browserLookStorage, 'new')
  const isStreaming = status === 'streaming' || status === 'submitted'
  const { conversationId } = useChatSessionContext()
  // A search hit or "Branched from" link may ask to scroll to a message.
  const focusedMessageId = useMessageFocus(conversationId, messages)

  return (
    <>
      <Conversation className="ph-mask">
        <ConversationContent>
          <BranchedFromLink />
          {messages.map((message, messageIndex) => {
            // The server's note that resumed this run after a restart is
            // shown as a notice, not as a message the user typed. A run cut
            // off before its first saved step lost the user's message, so the
            // request the note carries is shown as that message.
            if (isRunResumedMessage(message)) {
              const request = resumedRequestOf(message)
              return (
                <div key={message.id} className="roo-message-row w-full">
                  {request && (
                    <Message from="user">
                      <MessageContent className="roo-v13-user-message">
                        <MessageResponse
                          components={LOCAL_FILE_MARKDOWN_COMPONENTS}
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
                    Resumed after Roo restarted. The agent re-checks the page
                    before it continues.
                  </div>
                </div>
              )
            }
            // Likewise the server's note that continued a turn after a
            // temporary model provider error.
            if (isTurnContinuedMessage(message)) {
              return (
                <div
                  key={message.id}
                  data-message-id={message.id}
                  className="flex items-center justify-center gap-1.5 py-1 text-[11px] text-muted-foreground"
                >
                  <RotateCcw className="h-3 w-3" />
                  Continued after a temporary model provider error.
                </div>
              )
            }
            const action = getActionForMessage?.(message)
            const contextTabs =
              look === 'new' && action?.type === 'browseros'
                ? action.tabs
                : undefined
            const isLastMessage = messageIndex === messages.length - 1
            const segments = getMessageSegments(
              message,
              isLastMessage,
              isStreaming,
            )
            const toolBatches = segments.filter((s) => s.type === 'tool-batch')
            const lastToolBatchKey = toolBatches[toolBatches.length - 1]?.key

            const messageText = segments
              ?.filter((each) => each.type === 'text')
              ?.map((each) => each.text)
              ?.join('\n\n')

            // Previews wait for a streaming message to settle, so a path the
            // agent is still typing does not fetch a half-written name.
            const showPreviews = !(isLastMessage && isStreaming)

            return (
              <div
                key={message.id}
                className={
                  look === 'new'
                    ? 'roo-message-row flex flex-col gap-2'
                    : 'contents'
                }
              >
                <Message
                  from={message.role}
                  data-message-id={message.id}
                  className={cn(
                    'scroll-mt-4 rounded-lg transition-shadow duration-700',
                    focusedMessageId === message.id &&
                      'ring-2 ring-[var(--accent-orange)]/50 ring-offset-2 ring-offset-background',
                  )}
                >
                  {message.role === 'assistant' && <RooReplyMark />}
                  {contextTabs && <UserActionContext tabs={contextTabs} />}
                  <MessageContent
                    className={
                      message.role === 'user'
                        ? 'roo-v13-user-message'
                        : 'roo-v13-assistant-message'
                    }
                  >
                    {action ? (
                      <UserActionMessage
                        action={action}
                        contextAbove={look === 'new'}
                      />
                    ) : (
                      segments.map((segment) => {
                        switch (segment.type) {
                          case 'text':
                            return (
                              <MessageResponse
                                key={segment.key}
                                components={LOCAL_FILE_MARKDOWN_COMPONENTS}
                              >
                                {segment.text}
                              </MessageResponse>
                            )
                          case 'reasoning':
                            return (
                              <Reasoning
                                key={segment.key}
                                className="w-full"
                                isStreaming={segment.isStreaming}
                              >
                                <ReasoningTrigger />
                                <ReasoningContent>
                                  {segment.text}
                                </ReasoningContent>
                              </Reasoning>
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
                            return segment.nudgeType ===
                              'schedule_suggestion' ? (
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
                  {message.role === 'user' &&
                  (!action || action.type === 'browseros') &&
                  messageText.trim() ? (
                    <div className="roo-message-actions">
                      <UserMessageActions message={message} />
                    </div>
                  ) : null}
                </Message>
                {message.role === 'assistant' &&
                (!isLastMessage || !isStreaming) ? (
                  <div className="roo-message-actions">
                    <ChatMessageActions
                      message={message}
                      messageId={message.id}
                      messageText={messageText}
                    />
                  </div>
                ) : null}
              </div>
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
