import type { ConversationRunning } from '@roo/shared/schemas/conversation-panels'
import { useEffect, useMemo, useState } from 'react'
import { runningConversationsStorage } from '@/lib/browser/conversationPanelStorage'

/**
 * Conversations with a run in flight, with each run's id.
 *
 * The background broker keeps this from the server's panel stream, which
 * announces every run start and end (from the phone too), so no view polls
 * for it. Storage events reach a view only when the set changes.
 */
export function useRunningConversationRuns(): ConversationRunning[] {
  const [running, setRunning] = useState<ConversationRunning[]>([])
  useEffect(() => {
    let active = true
    void runningConversationsStorage
      .getValue()
      .then((value) => {
        if (active) setRunning(value)
      })
      .catch(() => undefined)
    const unwatch = runningConversationsStorage.watch((value) => {
      setRunning(value ?? [])
    })
    return () => {
      active = false
      unwatch()
    }
  }, [])
  return running
}

/** Conversations with a turn in flight, for the list's running badges. */
export function useRunningConversations(): { data: string[] } {
  const running = useRunningConversationRuns()
  const data = useMemo(
    () => running.map((run) => run.conversationId),
    [running],
  )
  return { data }
}
