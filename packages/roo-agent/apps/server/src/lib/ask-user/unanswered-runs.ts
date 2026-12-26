/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { NOBODY_ANSWERED_TEXT } from '@roo/shared/constants/tool-results'
import type { ActiveConversationRun } from '../../api/services/conversation-runs'
import { logger } from '../logger'
import type { AskUserBroker } from './ask-user-broker'

const ANSWER_LIMIT_MS = 24 * 60 * 60 * 1000
/** A timer may stand still while the computer sleeps, so the clock is read. */
const CHECK_EVERY_MS = 60_000

interface UnansweredRunsDeps {
  broker: Pick<AskUserBroker, 'subscribe'>
  activeRun: (
    conversationId: string,
  ) => Pick<ActiveConversationRun, 'panelsVisible'> | undefined
  /** Ends the run, which also withdraws its question. */
  stop: (conversationId: string, error: string) => Promise<unknown>
  limitMs?: number
  checkEveryMs?: number
  now?: () => number
}

/**
 * Ends a scheduled run when its question stays open for a day. Nobody may be
 * there to see it, and a run that waits for ever holds up the task. A chat
 * the user started waits as long as it takes. Returns a function that stops
 * watching.
 */
export function endUnansweredRuns({
  broker,
  activeRun,
  stop,
  limitMs = ANSWER_LIMIT_MS,
  checkEveryMs = CHECK_EVERY_MS,
  now = Date.now,
}: UnansweredRunsDeps): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const forget = (id: string) => {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }

  const unsubscribe = broker.subscribe((open) => {
    const openIds = new Set(open.map((request) => request.id))
    for (const id of timers.keys()) if (!openIds.has(id)) forget(id)

    for (const { id, conversationId, createdAt } of open) {
      if (!conversationId || timers.has(id)) continue
      if (activeRun(conversationId)?.panelsVisible !== false) continue
      const check = () => {
        const left = createdAt + limitMs - now()
        if (left > 0) {
          const timer = setTimeout(check, Math.min(left, checkEveryMs))
          timer.unref?.()
          timers.set(id, timer)
          return
        }
        timers.delete(id)
        stop(conversationId, NOBODY_ANSWERED_TEXT).catch((error) =>
          logger.warn('Could not end a scheduled run nobody answered', {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
          }),
        )
      }
      check()
    }
  })

  return () => {
    unsubscribe()
    for (const id of timers.keys()) forget(id)
  }
}
