import { ChevronDown, Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { NoProviderNotice } from '@/components/chat/NoProviderNotice'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  type AttachmentStager,
  attachmentSendError,
  createAttachmentStager,
  type StagedAttachment,
  toFilePart,
} from '@/lib/attachments'
import { createRooAction } from '@/lib/chat-actions/types'
import { browserLookStorage } from '@/lib/theme/appearance-storage'
import { useStoredValue } from '@/lib/theme/look-storage'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { parseGoalCommand } from '@/modules/chat/goal-command'
import { useJtbdPopup } from '@/modules/jtbd-popup/jtbd-popup.hooks'
import { AskUserCards } from './AskUserCard'
import { buildChatErrorProps } from './Chat.helpers'
import { ChatEmptyState } from './ChatEmptyState'
import { ChatError } from './ChatError'
import { ChatFooter } from './ChatFooter'
import { ChatTargetControls, HeaderProviderIcon } from './ChatHeader'
import { ChatMessages } from './ChatMessages'
import { GoalBanner } from './GoalBanner'
import { IncognitoNotice } from './IncognitoNotice'
import { SteerQueueCard } from './SteerQueueCard'

/**
 * @public
 */
export const Chat = () => {
  const {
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
    providers,
    handleSelectProvider,
    acpModelId,
    handleAcpModelChange,
    getActionForMessage,
    isRestoringConversation,
    isIncognito,
    retryLastTurn,
    hasAnyTarget,
    isSettled,
    sendBlocked,
    steerMessage,
    setConversationGoal,
    conversationId,
  } = useChatSessionContext()

  const {
    popupVisible,
    showDontShowAgain,
    recordMessageSent,
    triggerIfEligible,
    onTakeSurvey,
    onDismiss: onDismissJtbdPopup,
  } = useJtbdPopup()

  const [look] = useStoredValue(browserLookStorage, 'new')
  const [input, setInput] = useState('')
  const [attachedTabs, setAttachedTabs] = useState<chrome.tabs.Tab[]>([])
  // Files are validated, read and (for large images) downscaled once, when
  // attached, by the shared composer helpers; sending only maps them to parts.
  const [pendingAttachments, setPendingAttachments] = useState<
    StagedAttachment[]
  >([])

  // The list also lives in a ref, and adds go through one serial stager, so
  // two overlapping adds are validated against each other rather than the
  // same stale render (which let 12 files through to a 10-file server cap).
  const pendingAttachmentsRef = useRef<StagedAttachment[]>([])
  const replacePendingAttachments = (next: StagedAttachment[]) => {
    pendingAttachmentsRef.current = next
    setPendingAttachments(next)
  }
  const stagerRef = useRef<AttachmentStager | null>(null)
  // A batch still being read when the conversation changes belongs to the old
  // one: only the current stager may commit.
  const createStager = (): AttachmentStager => {
    const stager = createAttachmentStager({
      current: () => pendingAttachmentsRef.current,
      commit: (next) => {
        if (stagerRef.current === stager) replacePendingAttachments(next)
      },
    })
    return stager
  }
  stagerRef.current ??= createStager()

  const addFiles = async (files: File[]) => {
    const stager = stagerRef.current ?? createStager()
    const { errors } = await stager.add(files)
    for (const error of errors) toast.error(error.message)
  }

  const removeAttachment = (id: string) => {
    replacePendingAttachments(
      pendingAttachmentsRef.current.filter((entry) => entry.id !== id),
    )
  }

  // Files staged for one conversation are not carried into another (a search
  // hit, a branch, "Branched from", or a new conversation).
  const stagedForConversationRef = useRef(conversationId)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the conversation changes
  useEffect(() => {
    if (stagedForConversationRef.current === conversationId) return
    stagedForConversationRef.current = conversationId
    stagerRef.current = createStager()
    replacePendingAttachments([])
  }, [conversationId])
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
    setAccessMode(newMode)
  }

  const handleStop = () => {
    stop()
  }

  const toggleTabSelection = (tab: chrome.tabs.Tab) => {
    setAttachedTabs((prev) => {
      const isSelected = prev.some((t) => t.id === tab.id)
      if (isSelected) {
        return prev.filter((t) => t.id !== tab.id)
      }
      return [...prev, tab]
    })
  }

  const removeTab = (tabId?: number) => {
    setAttachedTabs((prev) => prev.filter((t) => t.id !== tabId))
  }

  /** `now` ("steer now") only applies while the agent is working. */
  const executeMessage = async (
    customMessageText?: string,
    options: { now?: boolean } = {},
  ) => {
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
    // stop: the server folds it into the agent's next step, or, with "steer
    // now", cuts the current turn short and makes it the next turn.
    if (status === 'streaming' || status === 'submitted') {
      if (goalCommand?.kind === 'set') {
        await setConversationGoal(goalCommand.goal)
      }
      if (!steerMessage({ text: sendText, now: options.now })) return
      setInput('')
      setAttachedTabs([])
      return
    }

    // A send the server would refuse keeps the draft (text and files).
    const staged = pendingAttachmentsRef.current
    const attachmentProblem = attachmentSendError(staged)
    if (attachmentProblem) {
      toast.error(attachmentProblem)
      return
    }

    // The goal must exist on the server before the turn that starts it.
    if (goalCommand?.kind === 'set') {
      await setConversationGoal(goalCommand.goal)
    }

    const files = staged.length ? staged.map(toFilePart) : undefined

    const sent = attachedTabs.length
      ? sendMessage({
          text: sendText,
          action: createRooAction({
            message: sendText,
            tabs: attachedTabs,
          }),
          files,
        })
      : sendMessage({
          text: sendText,
          files,
        })

    // Keep the draft when the send did not happen. Clearing unconditionally
    // threw away what the user typed whenever sendMessage refused, which is
    // every send made with nothing connected.
    if (!sent) return
    setInput('')
    setAttachedTabs([])
    replacePendingAttachments([])
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    void executeMessage()
  }

  const handleSteerNow = () => {
    void executeMessage(undefined, { now: true })
  }

  const handleSuggestionClick = (suggestion: string) => {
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
            mounted={mounted}
            onSuggestionClick={handleSuggestionClick}
          />
        ) : (
          <ChatMessages
            messages={messages}
            status={status}
            getActionForMessage={getActionForMessage}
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

      <AskUserCards />

      <GoalBanner />

      <SteerQueueCard />

      <ChatFooter
        targetControl={
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="roo-composer-pill roo-chat-target-pill"
                aria-label="Choose agent and model"
              >
                <HeaderProviderIcon
                  provider={selectedProvider}
                  useClaudeMark={look === 'new'}
                />
                <span className="truncate">
                  {selectedProvider?.name ?? 'Choose agent'}
                  {selectedProvider &&
                  (acpModelId || selectedProvider.modelLabel)
                    ? ` · ${acpModelId ?? selectedProvider.modelLabel}`
                    : ''}
                </span>
                <ChevronDown className="size-3 shrink-0" />
              </button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              className="flex w-max max-w-[calc(100vw-24px)] flex-wrap gap-1.5 p-2"
            >
              <ChatTargetControls
                providers={providers}
                selectedProvider={selectedProvider}
                onSelectProvider={handleSelectProvider}
                acpModel={
                  selectedProvider?.kind === 'acp' && selectedProvider.agentId
                    ? {
                        agentId: selectedProvider.agentId,
                        defaultLabel: selectedProvider.modelLabel,
                        modelId: acpModelId,
                        onModelChange: handleAcpModelChange,
                      }
                    : undefined
                }
              />
            </PopoverContent>
          </Popover>
        }
        accessMode={accessMode}
        onAccessModeChange={handleAccessModeChange}
        memoryEnabled={memoryEnabled}
        onToggleMemory={() => setMemoryEnabled((value) => !value)}
        input={input}
        onInputChange={setInput}
        onSubmit={handleSubmit}
        onSteerNow={handleSteerNow}
        status={status}
        onStop={handleStop}
        sendDisabled={!canSend}
        attachedTabs={attachedTabs}
        onToggleTab={toggleTabSelection}
        onRemoveTab={removeTab}
        attachments={pendingAttachments.map((entry) => ({
          id: entry.id,
          name: entry.name,
          mediaType: entry.mediaType,
          size: entry.size,
          previewUrl: entry.dataUrl,
        }))}
        onAddFiles={addFiles}
        onRemoveAttachment={removeAttachment}
      />
    </>
  )
}
