/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { useState } from 'react'
import { type ChatSessionOptions, useChatSession } from './chat-session.hooks'

type ChatSession = ReturnType<typeof useChatSession>

/**
 * The chat session with `ownSends`: how many times the user sent something here.
 * The transcript scrolls down when it changes (see ChatMessages).
 *
 * It wraps the actions the chat surfaces call instead of watching the message
 * list, because the list cannot tell who caused a new user message: one from
 * "Up next", another panel or a restored history looks the same, and must not
 * move someone who is reading further up. What the session sends by itself
 * does not pass through here either. A click that sends in another way calls
 * `countOwnSend` itself.
 *
 * Edit and resend needs no entry: it opens a new branch, whose transcript
 * mounts at the bottom.
 */
export function useOwnSends(options: ChatSessionOptions) {
  const [ownSends, setOwnSends] = useState(0)
  const countOwnSend = () => setOwnSends((count) => count + 1)
  const session = useChatSession({ ...options, onRetriedSend: countOwnSend })

  return {
    ...session,
    ownSends,
    countOwnSend,
    sendMessage: (params: Parameters<ChatSession['sendMessage']>[0]) => {
      const sent = session.sendMessage(params)
      if (sent) countOwnSend()
      return sent
    },
    steerMessage: (params: Parameters<ChatSession['steerMessage']>[0]) => {
      const sent = session.steerMessage(params)
      if (sent) countOwnSend()
      return sent
    },
    retryLastTurn: () => {
      countOwnSend()
      return session.retryLastTurn()
    },
    resumeGoal: async () => {
      // A run that is still going picks the goal up without a message.
      const sends =
        session.status !== 'streaming' && session.status !== 'submitted'
      const resumed = await session.resumeGoal()
      if (resumed && sends) countOwnSend()
      return resumed
    },
  }
}
