/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'
import { partsOf } from '../../../agent/message-validation'

const EXCERPT_CHARS = 500
const CUT_NOTE =
  '[The rest of this message was left out: the chat was too long to send whole.]'

/**
 * The chat with everything before its last message brought down to about
 * `maxChars` characters, pictures and other files included.
 *
 * The longest messages give way first, each to its beginning: one huge paste
 * or tool result is what makes a chat too long, and the short messages say
 * most of what the agent has to know. Only then do the oldest go altogether.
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
  return [...earlier.slice(first), ...messages.slice(-1)]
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
  return {
    ...message,
    parts: [{ type: 'text', text: text ? `${text}\n${CUT_NOTE}` : CUT_NOTE }],
  }
}
