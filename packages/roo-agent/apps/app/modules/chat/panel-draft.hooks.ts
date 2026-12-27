import { useEffect, useRef, useState } from 'react'
import type { SavedPanelDraft } from '@/lib/browser/panelDraftStorage'
import { usePanelDraftKeeper } from './chat-session-context'
import type { ShownChat } from './panel-draft'

/**
 * Keeps the composer's unsent text for the case that the browser reloads the
 * panel, and hands `restore` the one from before when this page has its chat.
 */
export function usePanelDraft({
  conversationId,
  isRestoring,
  hasMessages,
  text,
  attachedTabs,
  restore,
}: ShownChat & {
  text: string
  attachedTabs: chrome.tabs.Tab[]
  restore: (draft: SavedPanelDraft) => void
}): void {
  const keeper = usePanelDraftKeeper()
  const [isLoaded, setIsLoaded] = useState(false)
  const restoreRef = useRef(restore)
  restoreRef.current = restore

  useEffect(() => {
    let cancelled = false
    void keeper.load().then(() => {
      if (!cancelled) setIsLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [keeper])

  useEffect(() => {
    if (!isLoaded) return
    const chat = { conversationId, isRestoring, hasMessages }
    const saved = keeper.take(chat)
    // What it gives back is kept with the render it causes.
    if (saved) restoreRef.current(saved)
    else
      keeper.keep(
        chat,
        text,
        attachedTabs.flatMap((tab) => tab.id ?? []),
      )
  }, [
    keeper,
    isLoaded,
    conversationId,
    isRestoring,
    hasMessages,
    text,
    attachedTabs,
  ])

  useEffect(() => {
    window.addEventListener('pagehide', keeper.flush)
    document.addEventListener('visibilitychange', keeper.flush)
    return () => {
      window.removeEventListener('pagehide', keeper.flush)
      document.removeEventListener('visibilitychange', keeper.flush)
      keeper.flush()
    }
  }, [keeper])
}
