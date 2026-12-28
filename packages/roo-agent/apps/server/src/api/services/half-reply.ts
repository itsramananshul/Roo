/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * A reply that broke off in the middle of a text, and the one that goes on from
 * it. A model often starts its sentence over, and with a bad connection it does
 * so several times. The user should read it once.
 */

import type { UIMessage, UIMessageChunk } from 'ai'
import { isBlankReply } from '../../agent/message-validation'
import { takenOverBy } from './retried-message'
import type { TurnContinuedMetadata } from './run-recovery'

/** What `next` adds to `before`; undefined when it says something else. */
function restAfter(before: string, next: string): string | undefined {
  const start = before.trim()
  const text = next.trimStart()
  return start && text.startsWith(start) ? text.slice(start.length) : undefined
}

/**
 * Leaves out of a resumed turn's first text what stands there already. The rest
 * joins the text that broke off if that is still open (`openText`).
 */
export class RepeatFilter {
  private started: UIMessageChunk | undefined
  private startedId: string | undefined
  private text = ''
  private done = false
  private joins = false

  constructor(
    private readonly before: string,
    private readonly openText: string | undefined,
  ) {
    this.done = !before.trim()
  }

  pass(chunk: UIMessageChunk): UIMessageChunk[] {
    if (this.done) return [this.joined(chunk)]
    if (chunk.type === 'text-start') {
      this.started = chunk
      this.startedId = chunk.id
      return []
    }
    if (chunk.type === 'text-delta') return this.passText(chunk)
    if (chunk.type === 'text-end') {
      // All of it was there already.
      this.done = true
      this.joins = this.openText !== undefined
      return this.joins ? [this.joined(chunk)] : []
    }
    if (chunk.type.startsWith('tool-')) this.done = true
    return [chunk]
  }

  private passText(
    chunk: Extract<UIMessageChunk, { type: 'text-delta' }>,
  ): UIMessageChunk[] {
    this.text += chunk.delta
    if (this.before.trim().startsWith(this.text.trimStart())) return []
    this.done = true
    const rest = restAfter(this.before, this.text)
    if (rest !== undefined && this.openText !== undefined) {
      this.joins = true
      return [{ ...chunk, id: this.openText, delta: rest }]
    }
    const text = { ...chunk, delta: rest ?? this.text }
    return this.started ? [this.started, text] : [text]
  }

  private joined(chunk: UIMessageChunk): UIMessageChunk {
    if (
      !this.joins ||
      this.openText === undefined ||
      (chunk.type !== 'text-delta' && chunk.type !== 'text-end') ||
      chunk.id !== this.startedId
    ) {
      return chunk
    }
    if (chunk.type === 'text-end') this.joins = false
    return { ...chunk, id: this.openText }
  }
}

/** A note with which Roo itself went on, not the user with Try again. */
function isOwnRetry({ role, metadata }: UIMessage): boolean {
  const note = metadata as Partial<TurnContinuedMetadata> | undefined
  return role === 'user' && note?.turnContinued === true && !note.triedAgain
}

/**
 * The same for the saved chat: when the reply after the note `noteId` starts
 * over, the half text before the note goes. After several broken replies in a
 * row only the last note stays, and takes over what the first one did.
 */
export function withoutHalfReply(
  messages: UIMessage[],
  noteId: string,
): UIMessage[] {
  const at = messages.findIndex(({ id }) => id === noteId)
  const note = messages[at]
  const broken = messages[at - 1]
  const reply = messages[at + 1]
  if (
    !note ||
    !isOwnRetry(note) ||
    broken?.role !== 'assistant' ||
    reply?.role !== 'assistant'
  ) {
    return messages
  }
  const half = broken.parts.at(-1)
  const first = reply.parts.find(
    (part) => part.type === 'text' || 'toolCallId' in part,
  )
  if (
    half?.type !== 'text' ||
    first?.type !== 'text' ||
    restAfter(half.text, first.text) === undefined
  ) {
    return messages
  }
  const rest = { ...broken, parts: broken.parts.slice(0, -1) }
  if (!isBlankReply(rest)) return messages.with(at - 1, rest)
  const earlier = messages[at - 2]
  const takesOver = earlier && isOwnRetry(earlier) && takenOverBy(earlier)
  if (!takesOver) return messages.toSpliced(at - 1, 1)
  const metadata = { ...(note.metadata as object), takesOver }
  return messages.toSpliced(at - 2, 3, { ...note, metadata })
}
