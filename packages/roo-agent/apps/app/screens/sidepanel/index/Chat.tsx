import { Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { toast } from 'sonner'
import { LostTargetNotice } from '@/components/chat/LostTargetNotice'
import { NoProviderNotice } from '@/components/chat/NoProviderNotice'
import {
  type AttachmentStager,
  attachmentSendError,
  createAttachmentStager,
  type StagedAttachment,
  toFilePart,
} from '@/lib/attachments'
import { createRooAction } from '@/lib/chat-actions/types'
import { useFollowAttachedTabs } from '@/modules/chat/attached-tabs.hooks'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import {
  composerDraftOf,
  keepComposerDraft,
} from '@/modules/chat/composer-draft'
import { parseGoalCommand } from '@/modules/chat/goal-command'
import { usePanelDraft } from '@/modules/chat/panel-draft.hooks'
import { draftAfterSend } from '@/modules/chat-actions/draft-after-send'
import { useJtbdPopup } from '@/modules/jtbd-popup/jtbd-popup.hooks'
import { AskUserCards } from './AskUserCard'
import { buildChatErrorProps } from './Chat.helpers'
import { ChatEmptyState } from './ChatEmptyState'
import { ChatError, UnansweredTurn } from './ChatError'
import { ChatFooter } from './ChatFooter'
import type { ChatInputHandle } from './ChatInput'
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
    isUnanswered,
    canSend,
    selectedProvider,
    getActionForMessage,
    isRestoringConversation,
    lostTarget,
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

  // Coming back from the history screen picks up the draft left here. A
  // conversation being opened from there starts with its own.
  const [draft] = useState(() =>
    isRestoringConversation ? undefined : composerDraftOf(conversationId),
  )
  const [input, setInput] = useState(draft?.input ?? '')
  const [attachedTabs, setAttachedTabs] = useState<chrome.tabs.Tab[]>(
    draft?.attachedTabs ?? [],
  )
  useFollowAttachedTabs(setAttachedTabs)
  // Files are validated, read and (for large images) downscaled once, when
  // attached, by the shared composer helpers; sending only maps them to parts.
  const [pendingAttachments, setPendingAttachments] = useState<
    StagedAttachment[]
  >(draft?.attachments ?? [])

  // The list also lives in a ref, and adds go through one serial stager, so
  // two overlapping adds are validated against each other rather than the
  // same stale render (which let 12 files through to a 10-file server cap).
  const pendingAttachmentsRef = useRef<StagedAttachment[]>(pendingAttachments)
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

  const conversationIdRef = useRef(conversationId)
  conversationIdRef.current = conversationId

  const addFiles = async (files: File[]) => {
    const targetConversation = conversationId
    if (conversationIdRef.current !== targetConversation) {
      toast.error('The picture was not attached because the chat changed.')
      return
    }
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

  const latestDraftRef = useRef({
    conversationId,
    draft: { input, attachedTabs, attachments: pendingAttachments },
  })
  useEffect(() => {
    latestDraftRef.current = {
      conversationId,
      draft: { input, attachedTabs, attachments: pendingAttachments },
    }
  }, [conversationId, input, attachedTabs, pendingAttachments])
  useEffect(
    () => () => {
      const latest = latestDraftRef.current
      keepComposerDraft(latest.conversationId, latest.draft)
    },
    [],
  )
  const hasRestoredDraftRef = useRef(false)
  const composerRef = useRef<Pick<ChatInputHandle, 'prepend'>>(null)
  usePanelDraft({
    conversationId,
    isRestoring: isRestoringConversation,
    hasMessages: messages.length > 0,
    text: input,
    attachedTabs,
    restore: (saved) => {
      hasRestoredDraftRef.current = true
      // Typing went on while the page was reloaded: this is what came after.
      // Drawn at once, before the next key, Enter or dictation: until then
      // those still work with the text without it. React does not draw inside
      // an effect, so this waits for the effect to end.
      queueMicrotask(() => {
        // First what waits to be drawn, as the box is read below.
        flushSync(() => setInput((typed) => typed))
        flushSync(() => composerRef.current?.prepend(saved.text))
      })
      void chrome.tabs
        .query({})
        .then((tabs) =>
          setAttachedTabs(
            tabs.filter(
              (tab) =>
                tab.id !== undefined && saved.attachedTabIds.includes(tab.id),
            ),
          ),
        )
        .catch(() => undefined)
    },
  })
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    if (draft) return
    ;(async () => {
      const currentTab = (
        await chrome.tabs.query({
          active: true,
          currentWindow: true,
        })
      ).filter((tab) => tab.url?.startsWith('http'))
      if (!hasRestoredDraftRef.current) setAttachedTabs(currentTab)
    })()
  }, [draft])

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

  // A /goal is saved on the server before its message is sent. Pressing Enter
  // twice must not send it again meanwhile; anything else may be sent.
  const savingGoalRef = useRef<string | undefined>(undefined)
  const saveGoal = async (goal: string) => {
    savingGoalRef.current = goal
    try {
      const saved = await setConversationGoal(goal)
      if (!saved) toast.error('Couldn’t save the goal. Please try again.')
      return saved
    } finally {
      savingGoalRef.current = undefined
    }
  }

  /** Sends the draft as a turn of its own, after saving the goal it sets. */
  const startTurn = async (
    sendText: string,
    goal?: string,
    customMessageText?: string,
  ) => {
    // A send the server would refuse keeps the draft (text and files).
    const staged = pendingAttachmentsRef.current
    const attachmentProblem = attachmentSendError(staged)
    if (attachmentProblem) {
      toast.error(attachmentProblem)
      return
    }

    const sentTabs = attachedTabs
    const clearDraft = () => {
      setInput((draft) => draftAfterSend(draft, customMessageText))
      setAttachedTabs((prev) =>
        prev.filter((tab) => !sentTabs.some((sent) => sent.id === tab.id)),
      )
      replacePendingAttachments(
        pendingAttachmentsRef.current.filter(
          (entry) => !staged.some((sent) => sent.id === entry.id),
        ),
      )
    }

    const restoreDraft = () => {
      setInput((typed) => typed || input)
      setAttachedTabs((prev) => [
        ...sentTabs.filter(
          (sentTab) => !prev.some((tab) => tab.id === sentTab.id),
        ),
        ...prev,
      ])
      replacePendingAttachments([
        ...staged.filter(
          (sentEntry) =>
            !pendingAttachmentsRef.current.some(
              (entry) => entry.id === sentEntry.id,
            ),
        ),
        ...pendingAttachmentsRef.current,
      ])
    }

    // The goal must exist on the server before the turn that starts it. The
    // draft goes first: whatever is typed until then is the next message, and
    // a screen left now must not bring this one back. A refused send puts the
    // text, tabs and files back below.
    const startsGoal = goal !== undefined && (hasAnyTarget || !isSettled)
    if (startsGoal) {
      clearDraft()
      if (!(await saveGoal(goal))) {
        restoreDraft()
        return
      }
    }

    const files = staged.length ? staged.map(toFilePart) : undefined

    const sent = sentTabs.length
      ? sendMessage({
          text: sendText,
          action: createRooAction({
            message: sendText,
            tabs: sentTabs,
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
    if (sent && !startsGoal) clearDraft()
    if (!sent && startsGoal) restoreDraft()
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
      if (!(await setConversationGoal(null))) {
        toast.error('Couldn’t save the goal. Please try again.')
        return
      }
      setInput('')
      return
    }

    const goal = goalCommand?.kind === 'set' ? goalCommand.goal : undefined
    if (goal && goal === savingGoalRef.current) return
    const sendText = goal ?? messageText
    if (!sendText) return
    recordMessageSent()

    // A message typed while the agent is working joins that run. It is not a
    // stop: the server folds it into the agent's next step, or, with "steer
    // now", cuts the current turn short and makes it the next turn.
    if (status === 'streaming' || status === 'submitted') {
      // It joins as text only: attached tabs and files wait for the next turn.
      setInput((draft) => draftAfterSend(draft, customMessageText))
      if (goal && !(await saveGoal(goal))) {
        setInput((typed) => typed || input)
        return
      }
      steerMessage({ text: sendText, now: options.now })
      return
    }

    await startTurn(sendText, goal, customMessageText)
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
        {lostTarget && selectedProvider && (
          <LostTargetNotice
            kind={lostTarget}
            answeredBy={selectedProvider.name}
          />
        )}
        {agentUrlError && (
          <ChatError
            error={agentUrlError}
            providerType={selectedProvider?.type}
          />
        )}
        {chatErrorProps && <ChatError {...chatErrorProps} />}
        {isUnanswered && (
          <UnansweredTurn onRetry={() => void retryLastTurn()} />
        )}
        {isSettled && !hasAnyTarget && (
          <NoProviderNotice blocked={sendBlocked} />
        )}
      </main>

      {isIncognito && <IncognitoNotice />}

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
        onAttachmentError={(message) => toast.error(message)}
        composerRef={composerRef}
      />
    </>
  )
}
