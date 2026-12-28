import { Loader2 } from 'lucide-react'
import { type FC, useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { LostTargetNotice } from '@/components/chat/LostTargetNotice'
import { NoProviderNotice } from '@/components/chat/NoProviderNotice'
import { createAITabAction, createRooAction } from '@/lib/chat-actions/types'
import { parseGoalCommand } from '@/modules/chat/goal-command'
import { consumePendingHomeMessage } from '@/modules/chat/pending-home-message'
import { isAccessModeChangedMessage } from '@/modules/chat/run-resume'
import { useChatActions } from '@/modules/chat-actions/chat-actions.hooks'
import { useActiveConversation } from '@/modules/conversations/active-conversation-context'
import { conversationTitle } from '@/modules/conversations/history-list'
import { AskUserCards } from '@/screens/sidepanel/index/AskUserCard'
import { ChatEmptyState } from '@/screens/sidepanel/index/ChatEmptyState'
import { ChatError, UnansweredTurn } from '@/screens/sidepanel/index/ChatError'
import { ChatFooter } from '@/screens/sidepanel/index/ChatFooter'
import { ChatHeader } from '@/screens/sidepanel/index/ChatHeader'
import { ChatMessages } from '@/screens/sidepanel/index/ChatMessages'
import { GoalBanner } from '@/screens/sidepanel/index/GoalBanner'
import { SteerQueueCard } from '@/screens/sidepanel/index/SteerQueueCard'

export const NewTabChat: FC = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const hasSentInitialRef = useRef(false)
  // A handoff goal whose save failed stays retryable with its attachments.
  const failedHandoffRef = useRef<{ goal: string; send: () => void } | null>(
    null,
  )
  const { setId: setActiveConversationId } = useActiveConversation()

  const {
    messages,
    sendMessage,
    status,
    agentUrlError,
    chatError,
    isUnanswered,
    canSend,
    getActionForMessage,
    isRestoringConversation,
    restoreError,
    lostTarget,
    retryRestoreConversation,
    conversationId,
    providers,
    selectedProvider,
    handleSelectProvider,
    resetConversation,
    input,
    setInput,
    attachedTabs,
    mounted,
    accessMode,
    memoryEnabled,
    setMemoryEnabled,
    handleAccessModeChange,
    acpModelId,
    handleAcpModelChange,
    handleStop,
    toggleTabSelection,
    removeTab,
    handleSubmit,
    handleSteerNow,
    handleSuggestionClick,
    retryLastTurn,
    hasAnyTarget,
    isSettled,
    sendBlocked,
    setConversationGoal,
  } = useChatActions()

  useEffect(() => {
    setActiveConversationId(isRestoringConversation ? null : conversationId)
    return () => setActiveConversationId(null)
  }, [conversationId, isRestoringConversation, setActiveConversationId])

  // Send the initial message from URL query params (from /home search bar).
  // Guarded by ref to prevent double-fire in React Strict Mode.
  // biome-ignore lint/correctness/useExhaustiveDependencies: must only run once on mount
  useEffect(() => {
    if (hasSentInitialRef.current) return
    if (searchParams.has('conversationId')) return
    const pending = consumePendingHomeMessage(searchParams.get('handoff'))
    const query = pending?.text ?? ''
    const tabIdsParam = searchParams.get('tabs')
    if (!query && !pending?.files.length) return

    hasSentInitialRef.current = true
    // An older link may still carry `mode=chat|agent`; there is one mode, so
    // it is dropped with the rest of the params.
    setSearchParams({}, { replace: true })

    const actionType = searchParams.get('actionType')
    const tabName = searchParams.get('tabName')
    const tabDescription = searchParams.get('tabDescription')

    const goalCommand = parseGoalCommand(query)
    if (goalCommand?.kind === 'status') return
    if (goalCommand?.kind === 'clear') {
      void setConversationGoal(null).then((cleared) => {
        if (!cleared) toast.error('Couldn’t save the goal. Please try again.')
      })
      return
    }
    const goal = goalCommand?.kind === 'set' ? goalCommand.goal : undefined
    const sendText = goal ?? query
    const send = () => {
      if (tabIdsParam) {
        const tabIds = tabIdsParam.split(',').map(Number).filter(Boolean)
        chrome.tabs.query({}).then((allTabs) => {
          const matchedTabs = allTabs.filter(
            (t) => t.id !== undefined && tabIds.includes(t.id),
          )
          if (matchedTabs.length > 0) {
            const action =
              actionType === 'ai-tab' && tabName
                ? createAITabAction({
                    name: tabName,
                    description: tabDescription ?? '',
                    tabs: matchedTabs,
                  })
                : createRooAction({
                    message: sendText,
                    tabs: matchedTabs,
                  })
            sendMessage({ text: sendText, action, files: pending?.files })
          } else {
            sendMessage({ text: sendText, files: pending?.files })
          }
        })
      } else {
        sendMessage({ text: sendText, files: pending?.files })
      }
    }
    if (goal) {
      void (async () => {
        if (!(await setConversationGoal(goal))) {
          toast.error('Couldn’t save the goal. Please try again.')
          setInput(`/goal ${goal}`)
          failedHandoffRef.current = { goal, send }
          return
        }
        send()
      })()
    } else {
      send()
    }
  }, [])

  const handleSubmitWithHandoffRetry = (e: React.FormEvent) => {
    const retry = failedHandoffRef.current
    if (!retry) {
      handleSubmit(e)
      return
    }
    const command = parseGoalCommand(input)
    if (command?.kind !== 'set' || command.goal !== retry.goal) {
      failedHandoffRef.current = null
      handleSubmit(e)
      return
    }
    e.preventDefault()
    void (async () => {
      if (!(await setConversationGoal(retry.goal))) {
        toast.error('Couldn’t save the goal. Please try again.')
        return
      }
      failedHandoffRef.current = null
      setInput('')
      retry.send()
    })()
  }

  const handleNewConversation = () => {
    resetConversation()
  }

  const noTarget = isSettled && !hasAnyTarget
  if (!selectedProvider && !noTarget) return null

  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden">
      <ChatHeader
        selectedProvider={selectedProvider ?? null}
        providers={providers}
        onSelectProvider={handleSelectProvider}
        onNewConversation={handleNewConversation}
        hasMessages={messages.length > 0}
        hideHistory
        className="shrink-0 px-4 sm:px-8"
        acpModel={
          selectedProvider?.kind === 'acp' && selectedProvider.agentId
            ? {
                agentId: selectedProvider.agentId,
                modelId: acpModelId,
                defaultLabel: selectedProvider.modelLabel,
                onModelChange: handleAcpModelChange,
              }
            : undefined
        }
      />

      {/* Keep transcript and composer widths in sync; only the header spans the page. */}
      <main className="styled-scrollbar [&_[data-streamdown='code-block']]:!max-w-full [&_[data-streamdown='code-block']]:!w-auto [&_[data-streamdown='table-wrapper']]:!max-w-full [&_[data-streamdown='table-wrapper']]:!w-auto mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col space-y-4 overflow-y-auto overflow-x-hidden px-4 pt-4 sm:w-[calc(100%-4rem)] [&_[data-streamdown='code-block']]:overflow-x-auto [&_[data-streamdown='table-wrapper']]:overflow-x-auto">
        {isRestoringConversation ? (
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : messages.length === 0 && !restoreError ? (
          <ChatEmptyState
            mounted={mounted}
            onSuggestionClick={handleSuggestionClick}
          />
        ) : (
          <>
            {searchParams.has('conversationId') && messages.length > 0 && (
              <h1 className="mb-2 line-clamp-2 font-semibold text-lg">
                {conversationTitle(
                  messages
                    .findLast(
                      (message) =>
                        message.role === 'user' &&
                        !isAccessModeChangedMessage(message),
                    )
                    ?.parts?.filter((part) => part.type === 'text')
                    .map((part) => part.text)
                    .join(' ') ?? '',
                )}
              </h1>
            )}
            <ChatMessages
              messages={messages}
              status={status}
              getActionForMessage={getActionForMessage}
              showJtbdPopup={false}
              showDontShowAgain={false}
              onTakeSurvey={() => {}}
              onDismissJtbdPopup={() => {}}
            />
          </>
        )}
        {restoreError && (
          <div role="alert" className="rounded-lg border p-4 text-sm">
            <p>{restoreError}</p>
            <div className="mt-3 flex gap-4">
              <button
                type="button"
                onClick={retryRestoreConversation}
                className="underline underline-offset-2"
              >
                Try again
              </button>
              <button
                type="button"
                onClick={handleNewConversation}
                className="underline underline-offset-2"
              >
                New conversation
              </button>
            </div>
          </div>
        )}
        {lostTarget && selectedProvider && (
          <LostTargetNotice
            kind={lostTarget}
            answeredBy={selectedProvider.name}
            variant="inline"
          />
        )}
        {agentUrlError && (
          <ChatError
            error={agentUrlError}
            providerType={selectedProvider?.type}
          />
        )}
        {chatError && (
          <ChatError
            error={chatError}
            onRetry={() => {
              void retryLastTurn()
            }}
            providerType={selectedProvider?.type}
          />
        )}
        {isUnanswered && (
          <UnansweredTurn onRetry={() => void retryLastTurn()} />
        )}
        {noTarget && (
          <NoProviderNotice blocked={sendBlocked} variant="inline" />
        )}
      </main>

      <div className="mx-auto w-full max-w-5xl flex-shrink-0 px-4 pb-2 sm:w-[calc(100%-4rem)]">
        <AskUserCards />
        <GoalBanner />
        <SteerQueueCard />
        <ChatFooter
          chatId={isRestoringConversation ? null : conversationId}
          accessMode={accessMode}
          onAccessModeChange={handleAccessModeChange}
          memoryEnabled={memoryEnabled}
          onToggleMemory={() => setMemoryEnabled((value) => !value)}
          input={input}
          onInputChange={setInput}
          onSubmit={handleSubmitWithHandoffRetry}
          onSteerNow={handleSteerNow}
          status={status}
          onStop={handleStop}
          sendDisabled={!canSend}
          attachedTabs={attachedTabs}
          onToggleTab={toggleTabSelection}
          onRemoveTab={removeTab}
          onAttachmentError={(message) => toast.error(message)}
        />
      </div>
    </div>
  )
}
