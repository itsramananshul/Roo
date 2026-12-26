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

export function readStoredMessages(stored: string): UIMessage[] {
  try {
    return JSON.parse(stored) as UIMessage[]
  } catch {
    report()
    return wholeMessages(new TextEncoder().encode(stored)) as UIMessage[]
  }
}
