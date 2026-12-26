/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What an agent is told when it takes over a chat from one that was deleted.
 *
 * An agent is only sent its own messages (see conversation-owners.ts), so
 * without this the one that continues the chat would not know what it is about.
 * It gets the words alone, as plain text: the tool calls of another agent carry
 * names and ids that a model provider rejects. Only the prompt carries it; the
 * saved messages stay as they are.
 */

import type { UIMessage } from 'ai'

/** The newest part of a long chat is what a follow-up is about. */
const MAX_EARLIER_CHAT_CHARS = 40_000

function wordsOf(message: UIMessage): string {
  return message.parts
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim()
}

/** The words of `messages` as background for a prompt, or undefined for none. */
export function earlierChatText(messages: UIMessage[]): string | undefined {
  const lines = messages.flatMap((message) => {
    const words = wordsOf(message)
    if (!words) return []
    return [`${message.role === 'user' ? 'User' : 'Assistant'}: ${words}`]
  })
  if (lines.length === 0) return undefined
  const text = lines.join('\n\n')
  const shown =
    text.length > MAX_EARLIER_CHAT_CHARS
      ? `[…]\n${text.slice(-MAX_EARLIER_CHAT_CHARS)}`
      : text
  return `[Earlier in this chat the user talked to another agent, which is no longer available. You continue the chat. This is what was said; it is background, not something to do again.]\n${shown}\n[End of the earlier chat]`
}

/** Puts the earlier chat in front of the first thing the agent was asked. */
export function withEarlierChat(
  messages: UIMessage[],
  earlier: string | undefined,
): UIMessage[] {
  const index = messages.findIndex((message) => message.role === 'user')
  const first = messages[index]
  if (!earlier || !first) return messages
  return messages.with(index, {
    ...first,
    parts: [{ type: 'text', text: earlier }, ...first.parts],
  })
}
