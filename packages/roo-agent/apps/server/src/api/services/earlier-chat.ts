/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What an agent is told when it takes over a chat from one that was deleted.
 *
 * An agent is only sent its own messages (see conversation-owners.ts), so
 * without this the one that continues the chat would not know what it is about.
 * It gets the words and the user's answers alone, as plain text: the tool calls of another agent carry
 * names and ids that a model provider rejects. Only the prompt carries it; the
 * saved messages stay as they are.
 */

import type { UIMessage } from 'ai'
import { GOAL_CONTINUE_MESSAGE } from '../../agent/goals'
import { partsOf } from '../../agent/message-validation'
import {
  unansweredReason,
  withUndeliveredPromptText,
} from '../../agent/steering'
import { decisionsInChat } from '../../agent/user-decisions'
import { isServerNote, unsavedRequestOf } from './retried-message'

/** The newest part of a long chat is what a follow-up is about. */
const MAX_EARLIER_CHAT_CHARS = 40_000

/**
 * What was really said in a message. Roo writes some user messages itself, to
 * go on with a goal or an interrupted run; those are not the user's words. One
 * may carry a request that was never saved anywhere else.
 */
function wordsOf(message: UIMessage): string {
  if (isServerNote(message)) return unsavedRequestOf(message)?.trim() ?? ''
  const text = partsOf(message)
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim()
  return message.role === 'user' && text.endsWith(GOAL_CONTINUE_MESSAGE)
    ? text.slice(0, -GOAL_CONTINUE_MESSAGE.length).trim()
    : text
}

/** The words of `messages`, one paragraph each; empty for none. */
function chatText(messages: UIMessage[]): string {
  // A message its agent refused is marked as one to act on, which only that
  // agent and Try again may do.
  const unmarked = messages.map((message) =>
    unansweredReason(message) === 'refusedBeforeStart'
      ? { ...message, metadata: undefined }
      : message,
  )
  return withUndeliveredPromptText(unmarked)
    .flatMap((message) => {
      const words = wordsOf(message)
      return [
        ...decisionsInChat([message]).map(({ line }) => `[${line}]`),
        ...(words
          ? [`${message.role === 'user' ? 'User' : 'Assistant'}: ${words}`]
          : []),
      ]
    })
    .join('\n\n')
}

function asBackground(text: string): string {
  return `[Earlier in this chat the user talked to another agent or model. You continue the chat. This is what was said; it is background, not something to do again.]\n${text}\n[End of the earlier chat]`
}

/**
 * Adds to an agent's own `messages` what `earlier` ones said, each part in
 * front of the next thing the agent itself was asked. `transcript` is the whole
 * chat, which gives the order. A message the agent has itself is not repeated.
 */
export function withEarlierChat(
  messages: UIMessage[],
  transcript: UIMessage[],
  earlier: ReadonlySet<UIMessage>,
): UIMessage[] {
  const own = new Map(messages.map((message) => [message.id, message]))
  const parts: Array<{ before: string; text: string }> = []
  let said: UIMessage[] = []
  for (const message of transcript) {
    const ownMessage = own.get(message.id)
    if (!ownMessage) {
      if (earlier.has(message)) said.push(message)
      continue
    }
    if (message.role !== 'user') continue
    const text = chatText(said)
    if (text) parts.push({ before: message.id, text })
    said = []
  }

  const shown = new Map<string, string>()
  let room = MAX_EARLIER_CHAT_CHARS
  for (const { before, text } of parts.reverse()) {
    if (room <= 0) break
    shown.set(before, text.length > room ? `[…]\n${text.slice(-room)}` : text)
    room -= text.length
  }
  return messages.map((message) => {
    const text = shown.get(message.id)
    if (!text) return message
    return {
      ...message,
      parts: [{ type: 'text', text: asBackground(text) }, ...message.parts],
    }
  })
}
