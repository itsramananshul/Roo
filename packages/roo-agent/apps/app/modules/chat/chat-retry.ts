/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'
import type { ConversationRunState } from './conversation-run-client'
import { partsOf } from './message-parts'
import {
  isRunAbandonedMessage,
  isServerNote,
  resumedRequestIdOf,
  resumedRequestOf,
} from './run-resume'
import { isUndeliveredSteerMessage } from './steer-display'

type Message = Pick<UIMessage, 'id' | 'role' | 'metadata' | 'parts'>

/**
 * Something the user asked: not a server note, nor text never delivered. A
 * resume note counts when it stands for a message that was never saved.
 */
function isRequest(message: Message): boolean {
  if (message.role !== 'user' || isUndeliveredSteerMessage(message))
    return false
  return !isServerNote(message) || resumedRequestOf(message) !== undefined
}

export interface ShownRequest {
  id: string
  text: string
}

/** What this panel last asked. */
export function lastRequest(
  shown: readonly Message[],
): ShownRequest | undefined {
  const message = shown.findLast(isRequest)
  if (!message) return undefined
  return {
    id: resumedRequestIdOf(message) ?? message.id,
    text:
      resumedRequestOf(message) ??
      partsOf(message)
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join(''),
  }
}

/**
 * Where the server's transcript has the request this panel last made, or -1.
 * Only the id tells: another view may have asked the same words meanwhile.
 */
function lastRequestIndex(
  shown: readonly Message[],
  server: readonly Message[],
): number {
  const id = lastRequest(shown)?.id
  return server.findIndex(
    (message) =>
      message.role === 'user' &&
      (message.id === id ||
        (id !== undefined && resumedRequestIdOf(message) === id)),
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
 * A message in which only Roo itself says something, such as a warning about
 * a download. It answers nothing the user asked.
 */
function isRooNotice(message: Message): boolean {
  const metadata = message.metadata as { rooNotice?: unknown } | undefined
  return (
    message.role === 'assistant' &&
    metadata?.rooNotice === true &&
    partsOf(message).every(
      (part) => part.type === 'text' || part.type === 'step-start',
    )
  )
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
  const reply = after.findIndex(
    (message) => message.role === 'assistant' && !isRooNotice(message),
  )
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
  const last = saved.findLast(
    (message) => !isUndeliveredSteerMessage(message) && !isRooNotice(message),
  )
  return last?.role === 'assistant' && !isRunAbandonedMessage(last)
}

/**
 * Whether a reply says or does anything. A turn can fail before it does. One
 * that cannot be read did.
 */
function isReply(message: Message): boolean {
  if (message.role !== 'assistant' || isRooNotice(message)) return false
  const parts = partsOf(message)
  return (
    parts.length !== message.parts?.length ||
    parts.some(
      (part) =>
        part.type !== 'step-start' &&
        (part.type !== 'text' || part.text.trim() !== ''),
    )
  )
}

/**
 * The transcript as the server has it once the last request is tried again.
 *
 * If the agent had begun to answer, that stays and a note says that it went
 * on from there. Otherwise the message is sent anew, after the notes that the
 * failed run never delivered.
 */
export function withRetriedTurn(messages: UIMessage[]): UIMessage[] {
  const failed = messages.findLastIndex(isRequest)
  if (failed < 0) return messages
  const after = messages.slice(failed + 1)
  if (after.some(isReply)) {
    const last = messages.findLast(
      (message) => !isUndeliveredSteerMessage(message),
    )
    return [
      // A note that got no answer is replaced by this one.
      ...messages.filter(
        (message) => message !== last || !isServerNote(message),
      ),
      {
        id: crypto.randomUUID(),
        role: 'user',
        metadata: { turnContinued: true, triedAgain: true },
        parts: [{ type: 'text', text: 'Try again' }],
      },
    ]
  }
  return [
    ...messages.slice(0, failed),
    ...after.filter(
      (message) => message.role === 'user' || isRooNotice(message),
    ),
    ...messages.slice(failed, failed + 1),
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

/**
 * Whether the last request has no complete answer: none at all, or one that
 * broke off. A message Roo itself added to the chat is no answer.
 */
export function lacksAnswer(messages: readonly Message[]): boolean {
  if (!lastRequest(messages)) return false
  const last = messages.findLast(
    (message) =>
      !isUndeliveredSteerMessage(message) && !hasMark(message, 'rooNotice'),
  )
  return (
    !last ||
    !isReply(last) ||
    hasMark(last, 'replyCutOff') ||
    isRunAbandonedMessage(last)
  )
}

function hasMark(message: Message, name: string): boolean {
  const metadata = message.metadata as Record<string, unknown> | undefined
  return metadata?.[name] === true
}
