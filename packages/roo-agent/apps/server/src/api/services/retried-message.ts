/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which message of a conversation Try again is about.
 */

import type { UIMessage } from 'ai'
import { isBlankReply } from '../../agent/message-validation'
import { isUndeliveredSteer } from '../../agent/steering'
import type { ChatRequest } from '../types'

/** What the agent is told when its reply broke off and the user tries again. */
export const CONTINUE_AFTER_FAILURE_MESSAGE =
  'Your previous reply was cut off by an error, and the user asked you to try again. Continue the task from where you stopped. Do not repeat what you already said or redo steps that already succeeded. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.'

const NOTE_FLAGS = ['runResumed', 'turnContinued', 'accessModeChanged']

/** A user message the server wrote itself (InternalNoteMetadata). */
export function isServerNote(message: UIMessage): boolean {
  const metadata = message.metadata as Record<string, unknown> | undefined
  return (
    message.role === 'user' &&
    NOTE_FLAGS.some((flag) => metadata?.[flag] === true)
  )
}

/**
 * Whether this is the user's message with that id, or the resume note that
 * stands for it because it was never saved itself.
 */
export function holdsRequest(message: UIMessage, id: string): boolean {
  if (message.role !== 'user') return false
  const metadata = message.metadata as { requestId?: unknown } | undefined
  return message.id === id || metadata?.requestId === id
}

/** The text of a user message exactly as it was sent. */
export function typedText(message: UIMessage): string {
  return message.parts
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

export function isReply(message: UIMessage): boolean {
  return message.role === 'assistant' && !isBlankReply(message)
}

function isRequest(message: UIMessage): boolean {
  return (
    message.role === 'user' &&
    !isUndeliveredSteer(message) &&
    !isServerNote(message)
  )
}

/**
 * Where the message is that Try again sends anew, or -1 if the conversation
 * does not have it, or went on to another request after answering it. Without
 * an id (an older client) it is the last request, if that has the same text.
 */
export function retriedMessageIndex(
  messages: readonly UIMessage[],
  request: Pick<ChatRequest, 'message' | 'messageId'>,
): number {
  const { messageId } = request
  const index =
    messageId === undefined
      ? messages.findLastIndex(isRequest)
      : messages.findLastIndex((message) => holdsRequest(message, messageId))
  const found = messages[index]
  if (!found) return -1
  if (messageId === undefined && typedText(found) !== request.message) return -1
  const after = messages.slice(index + 1)
  const reply = after.findIndex(isReply)
  return reply >= 0 && after.slice(reply).some(isRequest) ? -1 : index
}
