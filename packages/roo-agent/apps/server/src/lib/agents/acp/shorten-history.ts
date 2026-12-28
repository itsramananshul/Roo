/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'
import { partsOf } from '../../../agent/message-validation'
import {
  decisionNote,
  decisionsInChat,
  repliesInChat,
} from '../../../agent/user-decisions'
import { isServerNote } from '../../../api/services/retried-message'

const EXCERPT_CHARS = 500
/** What the user decided in one shortened message. */
const EXCERPT_NOTE_CHARS = 2_000
/** What the user decided in the messages left out, as a share of the rest. */
const NOTE_RATIO = 0.15
const CUT_NOTE =
  '[The rest of this message was left out: the chat was too long to send whole.]'

/**
 * The chat with everything before its last message brought down to about
 * `maxChars` characters, pictures and other files included.
 *
 * The longest messages give way first, each to its beginning: one huge paste
 * or tool result is what makes a chat too long, and the short messages say
 * most of what the agent has to know. Only then do the oldest go altogether.
 * What the user answered and refused in them is told in a few lines.
 */
export function shortenHistory(
  messages: UIMessage[],
  maxChars: number,
): UIMessage[] {
  const earlier = messages.slice(0, -1)
  const sizes = earlier.map(sizeOf)
  let total = sizes.reduce((sum, size) => sum + size, 0)
  const longestFirst = [...sizes.keys()].sort((a, b) => sizes[b] - sizes[a])
  for (const index of longestFirst) {
    if (total <= maxChars) break
    const excerpt = excerptOf(earlier[index])
    const size = sizeOf(excerpt)
    if (size >= sizes[index]) break
    total += size - sizes[index]
    earlier[index] = excerpt
    sizes[index] = size
  }
  let first = 0
  while (total > maxChars && first < earlier.length) total -= sizes[first++]
  const left = messages.slice(0, first)
  const note = decisionNote(
    [...decisionsInChat(left), ...repliesInChat(left, isServerNote)]
      .sort((a, b) => a.at - b.at)
      .map(({ line }) => line),
    maxChars * NOTE_RATIO,
  )
  const rest = [...earlier.slice(first), ...messages.slice(-1)]
  if (!note || !rest[0]) return rest
  return [
    {
      ...rest[0],
      parts: [{ type: 'text', text: note }, ...partsOf(rest[0])],
    },
    ...rest.slice(1),
  ]
}

function sizeOf(message: UIMessage): number {
  return JSON.stringify(partsOf(message)).length
}

function excerptOf(message: UIMessage): UIMessage {
  const text = partsOf(message)
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .slice(0, EXCERPT_CHARS)
    // Not half of a character that takes two units, such as an emoji.
    .replace(/[\uD800-\uDBFF]$/, '')
  const note = decisionNote(
    decisionsInChat([message]).map(({ line }) => line),
    EXCERPT_NOTE_CHARS,
  )
  return {
    ...message,
    parts: [
      {
        type: 'text',
        text: [text, note, CUT_NOTE].filter(Boolean).join('\n'),
      },
    ],
  }
}
