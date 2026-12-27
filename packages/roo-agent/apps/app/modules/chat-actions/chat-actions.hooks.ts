import { useEffect, useState } from 'react'
import { createRooAction } from '@/lib/chat-actions/types'
import { useFollowAttachedTabs } from '@/modules/chat/attached-tabs.hooks'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import type { ChatAccessMode } from '@/modules/chat/chat-types'
import { draftAfterSend } from './draft-after-send'

export interface ChatActionsConfig {
  /** Auto-attach current active tab on mount (sidepanel only) */
  autoAttachActiveTab?: boolean
}

export function useChatActions(config: ChatActionsConfig = {}) {
  const session = useChatSessionContext()
  const { accessMode, setAccessMode, sendMessage, stop, status, steerMessage } =
    session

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

  const executeMessage = (
    customMessageText?: string,
    options: { now?: boolean } = {},
  ) => {
    const messageText = customMessageText ? customMessageText : input.trim()
    if (!messageText) return

    // A message typed while the agent works joins that run and waits in the
    // "Up next" queue, the same as in the side panel. "Send now" cuts the
    // current turn short and makes it the next turn.
    if (status === 'streaming' || status === 'submitted') {
      if (!steerMessage({ text: messageText, now: options.now })) return
      // It joins as text only: attached tabs wait for the next turn.
      setInput((draft) => draftAfterSend(draft, customMessageText))
      return
    }

    const sent = attachedTabs.length
      ? sendMessage({
          text: messageText,
          action: createRooAction({
            message: messageText,
            tabs: attachedTabs,
          }),
        })
      : sendMessage({ text: messageText })

    // Keep the draft when the send did not happen, so a refusal does not cost
    // the user what they typed.
    if (!sent) return
    setInput((draft) => draftAfterSend(draft, customMessageText))
    setAttachedTabs([])
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    executeMessage()
  }

  const handleSteerNow = () => {
    executeMessage(undefined, { now: true })
  }

  const handleSuggestionClick = (suggestion: string) => {
    executeMessage(suggestion)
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
