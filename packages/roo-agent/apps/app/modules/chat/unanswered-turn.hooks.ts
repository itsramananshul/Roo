/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'
import { useEffect, useState } from 'react'
import { hasLastRequest, lacksAnswer } from './chat-retry'
import { askConversationRunState } from './conversation-run-client'

/** How long to wait before asking again about a run that is not settled. */
const ASK_AGAIN_MS = 2_000

interface UnansweredTurnInput {
  conversationId: string
  messages: UIMessage[]
  /** Nothing is being sent, received, loaded or waited for in this view. */
  isIdle: boolean
  /** The user stopped the last turn here, so the view has only its half. */
  wasStopped: boolean
  resolveServerUrl: () => Promise<string>
}

/**
 * Whether Try again can be offered though there is no error: the last message
 * has no complete answer (Stop, a reload of the panel, a restart of Roo) and
 * nothing works on it. Only the server knows that last part, also of a run it
 * is about to resume, so it is asked first.
 */
export function useUnansweredTurn({
  conversationId,
  messages,
  isIdle,
  wasStopped,
  resolveServerUrl,
}: UnansweredTurnInput): boolean {
  const [unanswered, setUnanswered] = useState<UIMessage[]>()
  const mayLackAnswer = isIdle && (wasStopped || lacksAnswer(messages))

  // biome-ignore lint/correctness/useExhaustiveDependencies: the resolver is a new function on each render
  useEffect(() => {
    if (!mayLackAnswer) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const ask = async () => {
      const state = await resolveServerUrl()
        .then((url) =>
          askConversationRunState(url, conversationId, abort.signal),
        )
        .catch(() => 'unknown' as const)
      if (abort.signal.aborted) return
      if (state === 'unknown' || (state && state.status === 'running')) {
        timer = setTimeout(ask, ASK_AGAIN_MS)
        return
      }
      const run =
        state && hasLastRequest(messages, state.messages) ? state : undefined
      if (run?.status === 'completed') return
      if (lacksAnswer(run?.messages ?? messages)) setUnanswered(messages)
    }
    void ask()
    return () => {
      abort.abort()
      clearTimeout(timer)
      setUnanswered(undefined)
    }
  }, [mayLackAnswer, conversationId, messages])

  return mayLackAnswer && unanswered === messages
}
