/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * A chat is stored as one long JSON array. A damaged page in the middle makes
 * the whole array invalid, so this picks out the messages that are still whole.
 */

/** Searching gives up after reading the text this many times over. */
const MAX_PASSES = 20
/** How a stored message begins; parts inside a message can begin so as well. */
const MESSAGE_START = /\{"(?:id|role|parts|metadata)":/g

const ROLES: readonly unknown[] = ['user', 'assistant', 'system']

interface StoredMessage {
  id?: unknown
  role: string
  /** Messages of an older version have none, or something else here. */
  parts?: unknown
  content?: unknown
}

/** The complete messages in the readable bytes of a chat, in order. */
export function wholeMessages(bytes: Uint8Array): StoredMessage[] {
  const text = new TextDecoder().decode(bytes)
  const messages: StoredMessage[] = []
  let at = 0
  let budget = text.length * MAX_PASSES
  while (budget > 0) {
    MESSAGE_START.lastIndex = at
    const start = MESSAGE_START.exec(text)?.index
    if (start === undefined) break
    const end = objectEnd(text, start)
    budget -= (end ?? text.length) - start
    const message = end === null ? null : parseMessage(text.slice(start, end))
    if (message) messages.push(message)
    at = message && end !== null ? end : start + 1
  }
  return messages
}

/** The last thing the user wrote, as History shows it. */
export function lastUserText(messages: StoredMessage[]): string | null {
  const last = messages.findLast((message) => message.role === 'user')
  const parts = Array.isArray(last?.parts)
    ? last.parts
    : [{ text: last?.content }]
  const text = parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join(' ')
    .trim()
  return text ? text.slice(0, 200) : null
}

function objectEnd(text: string, start: number): number | null {
  let depth = 0
  let inString = false
  for (let at = start; at < text.length; at += 1) {
    const char = text[at]
    if (inString) {
      if (char === '\\') at += 1
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return at + 1
    }
  }
  return null
}

function parseMessage(json: string): StoredMessage | null {
  // The decoder puts U+FFFD where bytes were no text any more.
  if (json.includes('\uFFFD')) return null
  try {
    const value = JSON.parse(json) as Partial<StoredMessage>
    return isWholeMessage(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Without `parts` it has to look more like a message: inside a broken one there
 * can be other things with a role, like the button of a page.
 */
function isWholeMessage(value: Partial<StoredMessage>): value is StoredMessage {
  if (Array.isArray(value.parts)) return typeof value.role === 'string'
  return (
    typeof value.id === 'string' &&
    ROLES.includes(value.role) &&
    ('content' in value || 'parts' in value)
  )
}
