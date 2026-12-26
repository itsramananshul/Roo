/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useEffect, useRef } from 'react'
import {
  type RequestedConversation,
  requestedConversationStorage,
} from '@/lib/browser/conversationPanelStorage'
import { resolvePanelTabId } from '@/lib/browser/panelTab'
import { logError } from '@/lib/log-error'

/** Older than this, a request nobody took is stale and a new panel ignores it. */
const REQUEST_MAX_AGE_MS = 30_000

/**
 * Opens the conversation the user asked for outside this tab's panel (see
 * requestedConversationStorage), whether the panel is open or just mounting.
 */
export function useRequestedConversation(
  open: (conversationId: string) => void,
  enabled: boolean,
): void {
  const openRef = useRef(open)
  useEffect(() => {
    openRef.current = open
  })

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let takenAt: number | undefined
    const panelTab = resolvePanelTabId()
    const take = async (request: RequestedConversation | null) => {
      if (!request || Date.now() - request.at > REQUEST_MAX_AGE_MS) return
      const tabId = await panelTab
      if (cancelled || request.tabId !== tabId || request.at === takenAt) return
      takenAt = request.at
      openRef.current(request.conversationId)
      // Taken: this panel must not go back to it when it loads again.
      await requestedConversationStorage.setValue(null)
    }
    const report = (error: unknown) =>
      logError(error, { operation: 'open-requested-conversation' })
    const unwatch = requestedConversationStorage.watch((request) => {
      void take(request).catch(report)
    })
    void requestedConversationStorage.getValue().then(take).catch(report)
    return () => {
      cancelled = true
      unwatch()
    }
  }, [enabled])
}
