/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'
import type { ConversationRunState } from './conversation-run-client'
import {
  isRunAbandonedMessage,
  isRunResumedMessage,
  isTurnContinuedMessage,
  resumedRequestOf,
} from './run-resume'
import { isUndeliveredSteerMessage } from './steer-display'

type Message = Pick<UIMessage, 'id' | 'role' | 'metadata' | 'parts'>

/** Something the user asked: not a server note, nor text never delivered. */
function isRequest(message: Message): boolean {
  return (
    message.role === 'user' &&
    !isUndeliveredSteerMessage(message) &&
    !isRunResumedMessage(message) &&
    !isTurnContinuedMessage(message)
  )
}

function typedText(message: Message): string {
  return message.parts
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim()
}

/** What this panel last asked, whichever id the message has by now. */
export function lastRequestText(shown: readonly Message[]): string | undefined {
  const request = shown.findLast(isRequest)
  return request && typedText(request)
}

/**
 * Where the server's transcript has the request this panel last made, or -1.
 * The server gives a message its own id, so it is found by its text, but only
 * after the last message both sides know: the same words asked earlier in the
 * conversation are another request.
 */
function lastRequestIndex(
  shown: readonly Message[],
  server: readonly Message[],
): number {
  const asked = shown.findLastIndex(isRequest)
  const request = shown[asked]
  if (!request) return -1
  const sameId = server.findIndex((message) => message.id === request.id)
  if (sameId >= 0) return sameId
  const earlier = new Set(shown.slice(0, asked).map((message) => message.id))
  const known = server.findLastIndex((message) => earlier.has(message.id))
  const text = typedText(request)
  return server.findIndex(
    (message, index) =>
      index > known &&
      (isRequest(message)
        ? typedText(message) === text
        : resumedRequestOf(message)?.trim() === text),
  )
}

/** Whether the server has the request this panel last made. */
export function hasLastRequest(
  shown: readonly Message[],
  server: readonly Message[],
): boolean {
  return lastRequestIndex(shown, server) >= 0
}

/**
 * What Try again does, by the server's transcript of the last run:
 * - `resend`: the message never got there, or its turn failed.
 * - `show-run`: a run has it, or has answered it. Only the panel lost touch.
 * - `resend-later`: it was answered, but a message queued behind it failed.
 */
export function retryStep(
  shown: readonly Message[],
  state: Pick<ConversationRunState, 'status' | 'messages'>,
): 'resend' | 'show-run' | 'resend-later' {
  const index = lastRequestIndex(shown, state.messages)
  if (index < 0) return 'resend'
  if (state.status === 'running' || state.status === 'completed')
    return 'show-run'
  const after = state.messages.slice(index + 1)
  const reply = after.findIndex((message) => message.role === 'assistant')
  return reply >= 0 && after.slice(reply).some(isRequest)
    ? 'resend-later'
    : 'resend'
}

/**
 * Whether a saved conversation answers the last request. For a run the server
 * no longer knows, because it restarted since.
 */
export function savedAnswer(
  shown: readonly Message[],
  saved: readonly Message[],
): boolean {
  if (!hasLastRequest(shown, saved)) return false
  const last = saved.findLast((message) => !isUndeliveredSteerMessage(message))
  return last?.role === 'assistant' && !isRunAbandonedMessage(last)
}

/**
 * The transcript with notes the failed run never delivered placed before its
 * message, where the server has them once that message is sent again. Try
 * again sends the last message, which must be the one that failed.
 */
export function withRetriedMessageLast(messages: UIMessage[]): UIMessage[] {
  const end = messages.findLastIndex(
    (message) => !isUndeliveredSteerMessage(message),
  )
  const notes = messages.slice(end + 1)
  const failed = messages.findLastIndex(isRequest)
  if (notes.length === 0 || failed < 0) return messages
  return [
    ...messages.slice(0, failed),
    ...notes,
    ...messages.slice(failed, end + 1),
  ]
}

export interface RetryLastTurnInput {
  conversation: string
  lastUserMessageId: string | undefined
  retryAction: (
    conversation: string,
    lastUserMessageId: string | undefined,
  ) => Promise<'show-run' | 'resend'>
  clearError: () => void
  isSameConversation: (conversation: string) => boolean
  resend: () => Promise<void>
  showRun: (conversation: string) => Promise<void>
}

/**
 * Retries the last turn. The visible error belongs to the failed attempt, so
 * it is cleared as soon as Retry starts, whichever branch runs.
 */
export async function runRetryLastTurn(
  input: RetryLastTurnInput,
): Promise<void> {
  input.clearError()
  const action = await input.retryAction(
    input.conversation,
    input.lastUserMessageId,
  )
  if (!input.isSameConversation(input.conversation)) return
  if (action === 'resend') {
    await input.resend()
    return
  }
  await input.showRun(input.conversation)
}
