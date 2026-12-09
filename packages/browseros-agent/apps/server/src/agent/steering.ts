/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Mid-run instructions ("steering").
 *
 * The queue itself lives on the live run (see ConversationRuns), because it is
 * only meaningful while a turn is in flight. This module holds the one piece
 * that also applies after the turn: putting a delivered instruction back into
 * durable history.
 */

/**
 * Re-adds steered instructions to durable history.
 *
 * The SDK's finished message list does not contain text that was injected into
 * a step's prompt, so without this the next turn would reload a transcript with
 * the user's mid-run instructions missing. They are placed after the opening
 * user message, which is where the prompt put them.
 */
export function insertSteerMessages<T extends { role: string }>(
  messages: T[],
  steered: readonly string[],
  make: (text: string) => T,
): T[] {
  if (steered.length === 0) return messages
  const anchor = messages.findIndex((message) => message.role === 'user')
  const insertAt = anchor >= 0 ? anchor + 1 : messages.length
  return [
    ...messages.slice(0, insertAt),
    ...steered.map((text) => make(text)),
    ...messages.slice(insertAt),
  ]
}
