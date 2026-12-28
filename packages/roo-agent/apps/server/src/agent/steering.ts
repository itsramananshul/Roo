/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Mid-run instructions ("steering").
 *
 * The queue itself lives on the live run (see ConversationRuns), because it is
 * only meaningful while a turn is in flight. This module holds the pieces that
 * also apply around the turn: where a delivered instruction goes in the model
 * prompt and in durable history, and how an instruction the agent never saw is
 * kept instead of being dropped.
 */

import type { ModelMessage, UIMessage, UIMessageChunk } from 'ai'
import { isReadablePart, partsOf, withoutRooNotice } from './message-validation'

/**
 * Appends freshly delivered instructions to a model step's prompt.
 *
 * They go after the latest message, which is the moment they were delivered.
 * The AI SDK carries a step's prompt into the next step, so each instruction
 * is added exactly once and keeps that chronological place for the rest of
 * the turn; re-inserting the whole set every step would duplicate it.
 */
export function appendSteerModelMessages(
  messages: ModelMessage[],
  fresh: readonly string[],
): ModelMessage[] {
  if (fresh.length === 0) return messages
  return [
    ...messages,
    ...fresh.map(
      (text): ModelMessage => ({
        role: 'user',
        content: [{ type: 'text', text }],
      }),
    ),
  ]
}

/**
 * Re-adds steered instructions to durable history.
 *
 * The SDK's finished message list does not contain text that was injected into
 * a step's prompt, so without this the next turn would reload a transcript with
 * the user's mid-run instructions missing. They are placed right after the
 * user message that opened the current turn (`anchorId`), so they stay in the
 * turn they belong to. Without an anchor they follow the latest user message.
 */
export function insertSteerMessages<T extends { role: string; id?: string }, S>(
  messages: T[],
  steered: readonly S[],
  make: (steer: S) => T,
  anchorId?: string,
): T[] {
  if (steered.length === 0) return messages
  let anchor =
    anchorId === undefined
      ? -1
      : messages.findIndex((message) => message.id === anchorId)
  if (anchor < 0) anchor = messages.findLastIndex((m) => m.role === 'user')
  // Keep any instructions already placed after the anchor ahead of new ones.
  let insertAt = anchor >= 0 ? anchor + 1 : messages.length
  while (
    anchor >= 0 &&
    insertAt < messages.length &&
    messages[insertAt]?.role === 'user'
  ) {
    insertAt += 1
  }
  return [
    ...messages.slice(0, insertAt),
    ...steered.map(make),
    ...messages.slice(insertAt),
  ]
}

export type UndeliveredReason = 'stopped' | 'failed'

/** Metadata on a user message the agent never received (the run stopped or failed). */
export interface UndeliveredSteerMetadata {
  undeliveredSteer: true
  undeliveredReason?: UndeliveredReason
}

export function isUndeliveredSteer(message: {
  role: string
  metadata?: unknown
}): boolean {
  return (
    message.role === 'user' &&
    typeof message.metadata === 'object' &&
    message.metadata !== null &&
    (message.metadata as { undeliveredSteer?: unknown }).undeliveredSteer ===
      true
  )
}

/** A queued instruction that never reached the agent, as a history entry. */
export function undeliveredSteerMessage(
  id: string,
  text: string,
  reason: UndeliveredReason = 'stopped',
): UIMessage {
  return {
    id,
    role: 'user',
    metadata: {
      undeliveredSteer: true,
      undeliveredReason: reason,
    } satisfies UndeliveredSteerMetadata,
    parts: [{ type: 'text', text }],
  }
}

/** Why a request got no answer, as its agent is told the next time. */
const UNANSWERED_NOTES = {
  stoppedBeforeStart:
    '[Not started: the user stopped this before you began. Do not act on it unless the user asks for it, for example by writing "go on".',
  stoppedBeforeAnswer:
    '[Stopped: the user stopped this before you answered. Do not act on it unless the user asks for it, for example by writing "go on".',
  refusedBeforeStart:
    '[Not delivered: this message of the user did not reach you before. It is a normal request; act on it together with what follows.',
} as const

export type UnansweredReason = keyof typeof UNANSWERED_NOTES

/** Metadata on a request that got no answer, by the reason. */
export type UnansweredMetadata = Partial<Record<UnansweredReason, true>> & {
  /** Names of the files sent with it, which may not have reached the agent. */
  files?: string[]
}

export function unansweredReason(
  message: UIMessage,
): UnansweredReason | undefined {
  if (message.role !== 'user') return undefined
  const metadata = message.metadata as UnansweredMetadata | null | undefined
  return (Object.keys(UNANSWERED_NOTES) as UnansweredReason[]).find(
    (reason) => metadata?.[reason] === true,
  )
}

export function asUnanswered(
  message: UIMessage,
  reason: UnansweredReason,
  files: readonly string[] = [],
): UIMessage {
  const {
    stoppedBeforeStart: _start,
    stoppedBeforeAnswer: _answer,
    refusedBeforeStart: _refused,
    ...metadata
  } = (message.metadata ?? {}) as UnansweredMetadata
  return {
    ...message,
    metadata: {
      ...metadata,
      [reason]: true,
      ...(files.length > 0 && { files: [...files] }),
    } satisfies UnansweredMetadata,
  }
}

function unansweredNote(message: UIMessage, reason: UnansweredReason): string {
  const { files } = message.metadata as UnansweredMetadata
  const named = files?.length
    ? ` Files sent with it: ${files.map((name) => JSON.stringify(name)).join(', ')}. If you need one that you were not given, ask the user to attach it again.`
    : ''
  return `${UNANSWERED_NOTES[reason]}${named}]`
}

/** Whether its agent still has to hear why this message got no answer. */
function isUnexplained(messages: readonly UIMessage[], index: number): boolean {
  const message = messages[index]
  const reason = message && unansweredReason(message)
  if (!reason) return false
  const after = messages.slice(index + 1)
  if (reason === 'stoppedBeforeStart') return true
  // Its first words may arrive just after the Stop. What a background task of
  // an earlier request reports then is no answer to this one.
  if (reason === 'stoppedBeforeAnswer') {
    const next = after.find((each) => !isLateReply(each))
    return !next || !isAnswer(next)
  }
  // It was passed on with the next message that got an answer.
  return !after.some(isAnswerToWaiting)
}

/**
 * Whether an agent said or did something in a message, not only thought. One
 * that cannot be read did.
 */
export function isAnswer(message: UIMessage): boolean {
  const { parts } = withoutRooNotice(message)
  return (
    message.role === 'assistant' &&
    (!Array.isArray(parts) ||
      parts.some(
        (part) =>
          !isReadablePart(part) ||
          (part.type === 'text' && part.text.trim() !== '') ||
          part.type === 'file' ||
          part.type === 'dynamic-tool' ||
          part.type.startsWith('tool-'),
      ))
  )
}

/**
 * Marks what an agent said after its turn, for example once a background task
 * has finished. It answers nothing that was sent in the meantime.
 */
export const LATE_REPLY_METADATA = { lateReply: true } as const

function isLateReply(message: UIMessage): boolean {
  const metadata = message.metadata as { lateReply?: unknown } | undefined
  return metadata?.lateReply === true
}

function isAnswerToWaiting(message: UIMessage): boolean {
  return !isLateReply(message) && isAnswer(message)
}

/** The same for a piece of a reply that is still being written. */
export function isAnswerChunk(chunk: UIMessageChunk): boolean {
  return (
    (chunk.type === 'text-delta' && chunk.delta.trim() !== '') ||
    chunk.type === 'file' ||
    chunk.type.startsWith('tool-')
  )
}

/**
 * Appends pending undelivered entries that the list does not hold yet. One that
 * was saved when it was sent, and got no answer, is marked where it is.
 */
export function mergeUndeliveredSteers(
  messages: UIMessage[],
  pending: readonly UIMessage[],
): UIMessage[] {
  if (pending.length === 0) return messages
  const present = new Set(messages.map((message) => message.id))
  const missing = pending.filter((message) => !present.has(message.id))
  const marked = new Map(
    pending.filter(unansweredReason).map((message) => [message.id, message]),
  )
  const known = messages.some((message) => marked.has(message.id))
    ? messages.map((message) => {
        const mark = marked.get(message.id)
        const reason = mark && unansweredReason(mark)
        if (!reason) return message
        const { files } = mark.metadata as UnansweredMetadata
        return asUnanswered(message, reason, files)
      })
    : messages
  return missing.length > 0 ? [...known, ...missing] : known
}

const NOT_DELIVERED_NOTES: Record<UndeliveredReason, string> = {
  stopped:
    'the user stopped the run before this message reached you. Do not act on it unless the user asks again.',
  failed:
    'the run ended with an error before this message reached you. It is a normal instruction of the user and still counts; act on it together with what follows.',
}

/**
 * The prompt form of an undelivered instruction. It never reached the agent,
 * which must know that it did not follow it yet. After a Stop it must not
 * follow it now either; an error took nothing back.
 */
export function promptTextForUndeliveredSteer(
  text: string,
  reason: UndeliveredReason = 'stopped',
): string {
  return `[Not delivered: ${NOT_DELIVERED_NOTES[reason]}]\n${text}`
}

/**
 * Rewrites undelivered entries, and requests that got no answer, into their
 * prompt form; everything else is returned untouched. The caller restores
 * the raw text by id afterwards.
 */
export function withUndeliveredPromptText(messages: UIMessage[]): UIMessage[] {
  return messages.map((message, index) => {
    if (isUndeliveredSteer(message)) {
      const reason =
        (message.metadata as UndeliveredSteerMetadata | undefined)
          ?.undeliveredReason ?? 'stopped'
      // Already passed on with a message that got an answer: said again, the
      // agent would do it twice.
      if (
        reason === 'failed' &&
        messages.slice(index + 1).some(isAnswerToWaiting)
      ) {
        return message
      }
      return {
        ...message,
        parts: partsOf(message).map((part) =>
          part.type === 'text'
            ? {
                ...part,
                text: promptTextForUndeliveredSteer(part.text, reason),
              }
            : part,
        ),
      }
    }
    const reason = unansweredReason(message)
    if (reason && isUnexplained(messages, index)) {
      return {
        ...message,
        parts: [
          { type: 'text', text: unansweredNote(message, reason) },
          ...partsOf(message),
        ],
      }
    }
    return message
  })
}

/**
 * What an agent that knows the chat up to its last reply still has to hear: the
 * latest message, behind those right before it that it did not get or answer.
 */
export function latestUserTurn(messages: readonly UIMessage[]): UIMessage[] {
  const last = messages.findLastIndex((message) => message.role === 'user')
  if (last < 0) return []
  const isUnheard = (message: UIMessage) =>
    message.role === 'assistant'
      ? !isAnswer(message)
      : isUndeliveredSteer(message) || unansweredReason(message) !== undefined
  const first =
    messages.slice(0, last).findLastIndex((message) => !isUnheard(message)) + 1
  return [
    {
      ...messages[last],
      parts: messages
        .slice(first, last + 1)
        .flatMap((message) =>
          message.role === 'user' ? partsOf(message) : [],
        ),
    },
  ]
}

/**
 * Durable history must end on an assistant reply, ignoring undelivered notes
 * and what only Roo itself said.
 */
export function endsWithAssistantReply(
  messages: readonly UIMessage[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || isUndeliveredSteer(message)) continue
    if (partsOf(message).length > partsOf(withoutRooNotice(message)).length) {
      continue
    }
    return message.role === 'assistant'
  }
  return false
}
