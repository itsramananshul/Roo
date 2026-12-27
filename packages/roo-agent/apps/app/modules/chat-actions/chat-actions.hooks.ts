import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { createRooAction } from '@/lib/chat-actions/types'
import { useFollowAttachedTabs } from '@/modules/chat/attached-tabs.hooks'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { parseGoalCommand } from '@/modules/chat/goal-command'
import { draftAfterSend } from './draft-after-send'

export interface ChatActionsConfig {
  /** Auto-attach current active tab on mount (sidepanel only) */
  autoAttachActiveTab?: boolean
}

export function useChatActions(config: ChatActionsConfig = {}) {
  const session = useChatSessionContext()
  const {
    accessMode,
    setAccessMode,
    sendMessage,
    stop,
    status,
    steerMessage,
    setConversationGoal,
    hasAnyTarget,
    isSettled,
  } = session

  const [input, setInput] = useState('')
  const [attachedTabs, setAttachedTabs] = useState<chrome.tabs.Tab[]>([])
  useFollowAttachedTabs(setAttachedTabs)
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  // Auto-attach current tab on mount (sidepanel)
  useEffect(() => {
    if (!config.autoAttachActiveTab) return
    ;(async () => {
      const currentTab = (
        await chrome.tabs.query({ active: true, currentWindow: true })
      ).filter((tab) => tab.url?.startsWith('http'))
      setAttachedTabs(currentTab)
    })()
  }, [config.autoAttachActiveTab])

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

  // Saving a goal before its turn starts; pressing Enter twice must not send
  // it again meanwhile.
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

  const executeMessage = async (
    customMessageText?: string,
    options: { now?: boolean } = {},
  ) => {
    const raw = customMessageText ?? input
    const messageText = raw.trim()
    if (!messageText) return

    const goalCommand = parseGoalCommand(messageText)
    if (goalCommand?.kind === 'status') {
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

    // A message typed while the agent works joins that run and waits in the
    // "Up next" queue, the same as in the side panel. "Send now" cuts the
    // current turn short and makes it the next turn.
    if (status === 'streaming' || status === 'submitted') {
      if (goal && !(await saveGoal(goal))) return
      if (!steerMessage({ text: sendText, now: options.now })) return
      // It joins as text only: attached tabs wait for the next turn.
      setInput((draft) => draftAfterSend(draft, customMessageText))
      return
    }

    const startsGoal = goal !== undefined && (hasAnyTarget || !isSettled)
    if (startsGoal) {
      setInput((draft) => draftAfterSend(draft, customMessageText))
      if (!(await saveGoal(goal))) {
        setInput((typed) => typed || input)
        return
      }
    }

    const sent = attachedTabs.length
      ? sendMessage({
          text: sendText,
          action: createRooAction({
            message: sendText,
            tabs: attachedTabs,
          }),
        })
      : sendMessage({ text: sendText })

    // Keep the draft when the send did not happen, so a refusal does not cost
    // the user what they typed or attached.
    if (!sent && startsGoal) setInput((typed) => typed || input)
    if (!sent) return
    if (!startsGoal) {
      setInput((draft) => draftAfterSend(draft, customMessageText))
    }
    setAttachedTabs([])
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

  const { stop: _stop, ...restSession } = session

  return {
    ...restSession,
    input,
    setInput,
    attachedTabs,
    setAttachedTabs,
    mounted,
    accessMode,
    handleAccessModeChange,
    handleStop,
    toggleTabSelection,
    removeTab,
    executeMessage,
    handleSubmit,
    handleSteerNow,
    handleSuggestionClick,
  }
}
