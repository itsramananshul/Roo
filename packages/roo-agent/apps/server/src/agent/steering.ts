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

import type { ModelMessage, UIMessage } from 'ai'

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

/** Metadata on a user message the agent never received (the run stopped). */
export interface UndeliveredSteerMetadata {
  undeliveredSteer: true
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
export function undeliveredSteerMessage(id: string, text: string): UIMessage {
  return {
    id,
    role: 'user',
    metadata: { undeliveredSteer: true } satisfies UndeliveredSteerMetadata,
    parts: [{ type: 'text', text }],
  }
}

/** Metadata on a request that was stopped while its agent was starting. */
export interface StoppedBeforeStartMetadata {
  stoppedBeforeStart: true
}

export function isStoppedBeforeStart(message: UIMessage): boolean {
  const metadata = message.metadata as
    | Partial<StoppedBeforeStartMetadata>
    | null
    | undefined
  return message.role === 'user' && metadata?.stoppedBeforeStart === true
}

export function asStoppedBeforeStart(message: UIMessage): UIMessage {
  return {
    ...message,
    metadata: {
      ...(message.metadata as object | undefined),
      stoppedBeforeStart: true,
    } satisfies StoppedBeforeStartMetadata,
  }
}

/**
 * Appends pending undelivered entries that the list does not hold yet. One that
 * was saved when it was sent, and stopped since, is marked where it is.
 */
export function mergeUndeliveredSteers(
  messages: UIMessage[],
  pending: readonly UIMessage[],
): UIMessage[] {
  if (pending.length === 0) return messages
  const present = new Set(messages.map((message) => message.id))
  const missing = pending.filter((message) => !present.has(message.id))
  const stopped = new Set(
    pending.filter(isStoppedBeforeStart).map((message) => message.id),
  )
  const known = messages.some((message) => stopped.has(message.id))
    ? messages.map((message) =>
        stopped.has(message.id) ? asStoppedBeforeStart(message) : message,
      )
    : messages
  return missing.length > 0 ? [...known, ...missing] : known
}

/**
 * The prompt form of an undelivered instruction. The user typed it and then
 * stopped the run, so the agent must know it was not acted on rather than
 * treating it as an instruction it already followed or must now follow.
 */
export function promptTextForUndeliveredSteer(text: string): string {
  return `[Not delivered: the user stopped the run before this message reached you. Do not act on it unless the user asks again.]\n${text}`
}

/** The same for a request that was stopped while its agent was starting. */
const STOPPED_BEFORE_START_NOTE =
  '[Not started: the user stopped this before you began. Do not act on it unless the user asks for it, for example by writing "go on".]'

/**
 * Rewrites undelivered entries, and requests stopped before they began, into
 * their prompt form; everything else is returned untouched. The caller restores
 * the raw text by id afterwards.
 */
export function withUndeliveredPromptText(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (isUndeliveredSteer(message)) {
      return {
        ...message,
        parts: message.parts.map((part) =>
          part.type === 'text'
            ? { ...part, text: promptTextForUndeliveredSteer(part.text) }
            : part,
        ),
      }
    }
    if (isStoppedBeforeStart(message)) {
      return {
        ...message,
        parts: [
          { type: 'text', text: STOPPED_BEFORE_START_NOTE },
          ...message.parts,
        ],
      }
    }
    return message
  })
}

/**
 * What an agent that knows the chat up to its last reply still has to hear: the
 * latest message, behind those right before it that never reached it.
 */
export function latestUserTurn(messages: readonly UIMessage[]): UIMessage[] {
  const last = messages.findLastIndex((message) => message.role === 'user')
  if (last < 0) return []
  const isUnheard = (message: UIMessage) =>
    isUndeliveredSteer(message) || isStoppedBeforeStart(message)
  const first =
    messages.slice(0, last).findLastIndex((message) => !isUnheard(message)) + 1
  return [
    {
      ...messages[last],
      parts: messages
        .slice(first, last + 1)
        .flatMap((message) => message.parts),
    },
  ]
}

/** Durable history must end on an assistant reply, ignoring undelivered notes. */
export function endsWithAssistantReply(
  messages: readonly UIMessage[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || isUndeliveredSteer(message)) continue
    return message.role === 'assistant'
  }
  return false
}
