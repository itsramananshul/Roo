import { Loader2, Target, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { NoProviderNotice } from '@/components/chat/NoProviderNotice'
import { createBrowserOSAction } from '@/lib/chat-actions/types'
import {
  SIDEPANEL_AI_TRIGGERED_EVENT,
  SIDEPANEL_MODE_CHANGED_EVENT,
  SIDEPANEL_STOP_CLICKED_EVENT,
  SIDEPANEL_SUGGESTION_CLICKED_EVENT,
  SIDEPANEL_TAB_REMOVED_EVENT,
  SIDEPANEL_TAB_TOGGLED_EVENT,
} from '@/lib/constants/analyticsEvents'
import { track } from '@/lib/metrics/track'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { parseGoalCommand } from '@/modules/chat/goal-command'
import { useJtbdPopup } from '@/modules/jtbd-popup/jtbd-popup.hooks'
import { buildChatErrorProps } from './Chat.helpers'
import { ChatEmptyState } from './ChatEmptyState'
import { ChatError } from './ChatError'
import { ChatFooter } from './ChatFooter'
import { ChatMessages } from './ChatMessages'
import { IncognitoNotice } from './IncognitoNotice'

/**
 * @public
 */
export const Chat = () => {
  const {
    mode,
    accessMode,
    setAccessMode,
    memoryEnabled,
    setMemoryEnabled,
    messages,
    sendMessage,
    status,
    stop,
    agentUrlError,
    chatError,
    canSend,
    selectedProvider,
    getActionForMessage,
    liked,
    onClickLike,
    disliked,
    onClickDislike,
    isRestoringConversation,
    isIncognito,
    retryLastTurn,
    hasAnyTarget,
    isSettled,
    sendBlocked,
    steerMessage,
    goal,
    setConversationGoal,
  } = useChatSessionContext()

  const {
    popupVisible,
    showDontShowAgain,
    recordMessageSent,
    triggerIfEligible,
    onTakeSurvey,
    onDismiss: onDismissJtbdPopup,
  } = useJtbdPopup()

  const [input, setInput] = useState('')
  const [attachedTabs, setAttachedTabs] = useState<chrome.tabs.Tab[]>([])
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    ;(async () => {
      const currentTab = (
        await chrome.tabs.query({
          active: true,
          currentWindow: true,
        })
      ).filter((tab) => tab.url?.startsWith('http'))
      setAttachedTabs(currentTab)
    })()
  }, [])

  // Trigger JTBD popup when AI finishes responding
  const previousChatStatus = useRef(status)
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally only trigger on status change
  useEffect(() => {
    const aiWasProcessing =
      previousChatStatus.current === 'streaming' ||
      previousChatStatus.current === 'submitted'
    const aiJustFinished = aiWasProcessing && status === 'ready'

    if (aiJustFinished && messages.length > 0) {
      triggerIfEligible()
    }
    previousChatStatus.current = status
  }, [status])

  const handleAccessModeChange = (newMode: ChatAccessMode) => {
    track(SIDEPANEL_MODE_CHANGED_EVENT, { from: accessMode, to: newMode })
    setAccessMode(newMode)
  }

  const handleStop = () => {
    track(SIDEPANEL_STOP_CLICKED_EVENT)
    stop()
  }

  const toggleTabSelection = (tab: chrome.tabs.Tab) => {
    setAttachedTabs((prev) => {
      const isSelected = prev.some((t) => t.id === tab.id)
      track(SIDEPANEL_TAB_TOGGLED_EVENT, {
        action: isSelected ? 'removed' : 'added',
      })
      if (isSelected) {
        return prev.filter((t) => t.id !== tab.id)
      }
      return [...prev, tab]
    })
  }

  const removeTab = (tabId?: number) => {
    track(SIDEPANEL_TAB_REMOVED_EVENT)
    setAttachedTabs((prev) => prev.filter((t) => t.id !== tabId))
  }

  const executeMessage = async (customMessageText?: string) => {
    const raw = customMessageText ?? input
    const messageText = raw.trim()
    if (!messageText) return

    const goalCommand = parseGoalCommand(messageText)
    if (goalCommand?.kind === 'status') {
      // The banner above the composer already shows the goal.
      setInput('')
      return
    }
    if (goalCommand?.kind === 'clear') {
      await setConversationGoal(null)
      setInput('')
      return
    }

    const sendText =
      goalCommand?.kind === 'set' ? goalCommand.goal : messageText
    if (!sendText) return
    recordMessageSent()

    // A message typed while the agent is working joins that run. It is not a
    // stop: the server folds it into the agent's next step.
    if (status === 'streaming' || status === 'submitted') {
      if (goalCommand?.kind === 'set') {
        await setConversationGoal(goalCommand.goal)
      }
      if (!steerMessage({ text: sendText })) return
      setInput('')
      setAttachedTabs([])
      return
    }

    // The goal must exist on the server before the turn that starts it.
    if (goalCommand?.kind === 'set') {
      await setConversationGoal(goalCommand.goal)
    }

    const sent = attachedTabs.length
      ? sendMessage({
          text: sendText,
          action: createBrowserOSAction({
            mode,
            message: sendText,
            tabs: attachedTabs,
          }),
        })
      : sendMessage({ text: sendText })

    // Keep the draft when the send did not happen. Clearing unconditionally
    // threw away what the user typed whenever sendMessage refused, which is
    // every send made with nothing connected.
    if (!sent) return
    setInput('')
    setAttachedTabs([])
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (messages.length === 0) {
      track(SIDEPANEL_AI_TRIGGERED_EVENT, {
        mode,
        tabs_count: attachedTabs.length,
      })
    }
    void executeMessage()
  }

  const handleSuggestionClick = (suggestion: string) => {
    track(SIDEPANEL_SUGGESTION_CLICKED_EVENT, { mode })
    void executeMessage(suggestion)
  }

  const chatErrorProps = buildChatErrorProps({
    chatError,
    selectedProvider,
    retryLastTurn,
  })

  return (
    <>
      <main className="mt-4 flex h-full flex-1 flex-col space-y-4 overflow-y-auto">
        {isRestoringConversation ? (
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : messages.length === 0 ? (
          <ChatEmptyState
            mode={mode}
            mounted={mounted}
            onSuggestionClick={handleSuggestionClick}
          />
        ) : (
          <ChatMessages
            messages={messages}
            status={status}
            getActionForMessage={getActionForMessage}
            liked={liked}
            onClickLike={onClickLike}
            disliked={disliked}
            onClickDislike={onClickDislike}
            showJtbdPopup={popupVisible}
            showDontShowAgain={showDontShowAgain}
            onTakeSurvey={onTakeSurvey}
            onDismissJtbdPopup={onDismissJtbdPopup}
          />
        )}
        {agentUrlError && (
          <ChatError
            error={agentUrlError}
            providerType={selectedProvider?.type}
          />
        )}
        {chatErrorProps && <ChatError {...chatErrorProps} />}
        {isSettled && !hasAnyTarget && (
          <NoProviderNotice blocked={sendBlocked} />
        )}
      </main>

      {isIncognito && <IncognitoNotice />}

      {goal && (
        <div className="mx-3 mb-1 flex items-center gap-2 rounded-lg border border-[var(--accent-orange)]/30 bg-[var(--accent-orange)]/5 px-2.5 py-1.5 text-xs">
          <Target className="h-3.5 w-3.5 shrink-0 text-[var(--accent-orange)]" />
          <span className="min-w-0 flex-1 truncate" title={goal.text}>
            <span className="font-medium">Goal:</span> {goal.text}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {goal.status === 'active' ? 'working' : goal.status}
          </span>
          <button
            type="button"
            title="Clear goal"
            onClick={() => void setConversationGoal(null)}
            className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
            <span className="sr-only">Clear goal</span>
          </button>
        </div>
      )}

      <ChatFooter
        mode={mode}
        accessMode={accessMode}
        onAccessModeChange={handleAccessModeChange}
        memoryEnabled={memoryEnabled}
        onToggleMemory={() => setMemoryEnabled((value) => !value)}
        input={input}
        onInputChange={setInput}
        onSubmit={handleSubmit}
        status={status}
        onStop={handleStop}
        sendDisabled={!canSend}
        attachedTabs={attachedTabs}
        onToggleTab={toggleTabSelection}
        onRemoveTab={removeTab}
      />
    </>
  )
}
