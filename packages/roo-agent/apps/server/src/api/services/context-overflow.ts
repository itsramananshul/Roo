/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What to do when the provider refuses a chat because it is too long.
 *
 * Roo shortens a chat to the window it believes the model has. That number can
 * be wrong (a custom or local model), and then the same refused history would
 * go out with every further message. So the refusal itself says how far to
 * shorten, and the task goes on with what is left.
 */

import {
  type ChatError,
  parseChatErrorEnvelope,
  serializeChatError,
} from '@roo/shared/schemas/chat-error'
import { CONTEXT_LENGTH_TITLE } from '../../agent/chat-error'

/** No model Roo can work with has less room than this. */
const SMALLEST_WINDOW_TOKENS = 4_096

/** Goes on with a task whose chat had to be shortened in the middle of it. */
export const RESUME_AFTER_SHORTENING_MESSAGE =
  'This chat had become too long for the model, so older parts were left out. Continue the task from where you stopped. Do not repeat what you already said or redo steps that already succeeded.'

/** The refusal in an error chunk; undefined for every other error. */
export function contextOverflow(errorText: string): ChatError | undefined {
  const error = parseChatErrorEnvelope(errorText)
  // A message that could not be built has the same code, but is not too long.
  return error?.code === 'context_length' &&
    error.title === CONTEXT_LENGTH_TITLE
    ? error
    : undefined
}

/** Where providers name the limit. What was sent is often named next to it. */
const NAMED_LIMITS = [
  /> ?(\d{4,})/,
  /(\d{4,}) (?:tokens )?maximum/i,
  /maximum (?:context|prompt) (?:length|window|size)[^\d\n]{0,20}(\d{4,})/i,
  /maximum number of tokens allowed[^\d\n]{0,8}(\d{4,})/i,
  /(?:context (?:length|window|size|limit)|limit)[^\d\n]{0,12}(\d{4,})/i,
]

/** The window the provider names in its refusal, in tokens. */
export function namedLimit(error: ChatError): number | undefined {
  const text = `${error.message}\n${error.details ?? ''}`.replace(
    /(\d),(?=\d{3})/g,
    '$1',
  )
  for (const pattern of NAMED_LIMITS) {
    const limit = pattern.exec(text)?.[1]
    if (limit) return Number(limit)
  }
  return undefined
}

/**
 * The window to try after `error` refused `sentTokens` sent for `window`.
 * Always smaller than before, so repeating this ends: undefined once the
 * shortest chat was refused too.
 */
export function shorterWindow(
  error: ChatError,
  window: number,
  sentTokens: number | undefined,
  attempt: number,
): number | undefined {
  const named = namedLimit(error)
  const refused = Math.min(window, sentTokens || window)
  // Mostly the chat grew just past the limit, so the first cut is a small one.
  const next =
    named !== undefined && named < window && named >= SMALLEST_WINDOW_TOKENS
      ? named
      : Math.floor(refused * (attempt === 0 ? 2 / 3 : 1 / 2))
  return next >= SMALLEST_WINDOW_TOKENS ? next : undefined
}

/** What the user reads when even the shortest chat is refused. */
export function stillTooLong(error: ChatError): string {
  return serializeChatError({
    ...error,
    message:
      'Roo left out everything older, and this is still too long for the model. Send your last message or its files in smaller parts, or pick a model with a larger context window.',
  })
}
