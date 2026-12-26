/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Reads the stored messages of a chat. SQLite does not notice a text that was
 * damaged, only that it is still a text. Such a chat opens with the messages
 * that are whole, instead of not at all.
 */

import type { UIMessage } from 'ai'
import { wholeMessages } from './cut-messages'

let report = () => {}

/** Sets who is told when a chat's text turns out to be broken. */
export function onUnreadableMessages(listener: () => void): void {
  report = listener
}

/** The messages Roo can show, and whether some are missing among them. */
export function parseStoredMessages(stored: string): {
  messages: UIMessage[]
  isBroken: boolean
} {
  try {
    const messages: unknown = JSON.parse(stored)
    if (Array.isArray(messages) && messages.every(isMessage)) {
      return { messages, isBroken: false }
    }
  } catch {
    // The same as a text of another shape.
  }
  report()
  const whole = wholeMessages(new TextEncoder().encode(stored))
  return { messages: whole as UIMessage[], isBroken: true }
}

export function readStoredMessages(stored: string): UIMessage[] {
  return parseStoredMessages(stored).messages
}

/** Messages of an older version have no parts, or others; they are not broken. */
function isMessage(value: unknown): value is UIMessage {
  return typeof (value as Partial<UIMessage> | null)?.role === 'string'
}
