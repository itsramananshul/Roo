/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Which message of a conversation Try again is about.
 */

import { getToolName, isToolUIPart, type UIMessage } from 'ai'
import {
  INTERRUPTED_TOOL_ERROR_TEXT,
  isBlankReply,
  partsOf,
  STOPPED_TOOL_ERROR_TEXT,
  withoutRooNotice,
} from '../../agent/message-validation'
import { isUndeliveredSteer } from '../../agent/steering'
import { decisionsInChat } from '../../agent/user-decisions'
import type { ChatRequest } from '../types'
import { quoteRequest, withoutHalfSigns } from './run-recovery'

/** What the agent is told when its reply broke off and the user tries again. */
export const CONTINUE_AFTER_FAILURE_MESSAGE =
  'Your previous reply was cut off, and the user asked you to try again. Continue the task from where you stopped. Do not repeat what you already said or redo steps that already succeeded. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.'

/** Message metadata on a reply whose turn failed or was stopped halfway. */
interface ReplyCutOffMetadata {
  replyCutOff: true
}

/**
 * Message metadata on a message that goes on from an earlier one: what the user
 * added while the agent worked ("steer now" included), or a note to go on. The
 * earlier message is settled by it, with or without a reply of its own.
 */
export interface TakesOverMetadata {
  /** Id of the earlier message, as in `requestIn`. */
  takesOver?: string
}

const NOTE_FLAGS = [
  'runResumed',
  'turnContinued',
  'accessModeChanged',
  'goalContinued',
]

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
  // Older versions saved the text itself, without parts.
  const { content } = message as { content?: unknown }
  if (!Array.isArray(message.parts) && typeof content === 'string') {
    return content
  }
  return partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

export function isReply(message: UIMessage): boolean {
  return (
    message.role === 'assistant' && !isBlankReply(withoutRooNotice(message))
  )
}

function isRequest(message: UIMessage): boolean {
  return (
    message.role === 'user' &&
    !isUndeliveredSteer(message) &&
    !isServerNote(message)
  )
}

/** A request, or the resume note that shows one that was never saved. */
function asksSomething(message: UIMessage): boolean {
  return isRequest(message) || unsavedRequestOf(message) !== undefined
}

/** What the user asked in a note that stands for a message never saved. */
export function unsavedRequestOf(message: UIMessage): string | undefined {
  if (message.role !== 'user') return undefined
  const metadata = message.metadata as { request?: unknown } | undefined
  return typeof metadata?.request === 'string' ? metadata.request : undefined
}

/** What the user asked in a message, and the id they know it by. */
export function requestIn(message: UIMessage): { id: string; text: string } {
  const metadata = message.metadata as { requestId?: unknown } | undefined
  const id = metadata?.requestId
  return {
    id: typeof id === 'string' ? id : message.id,
    text: unsavedRequestOf(message) ?? typedText(message),
  }
}

/** The id of the earlier message this one goes on from. */
export function takenOverBy(message: UIMessage): string | undefined {
  if (message.role !== 'user') return undefined
  return (message.metadata as TakesOverMetadata | undefined)?.takesOver
}

/**
 * How many user messages at the end of a chat the last one works on: itself,
 * and those from the request it goes on from.
 */
export function countTurnMessages(messages: readonly UIMessage[]): number {
  let start = messages.findLastIndex((message) => message.role === 'user')
  for (;;) {
    const from = messages[start] && takenOverBy(messages[start])
    if (from === undefined) break
    const earlier = messages
      .slice(0, start)
      .findLastIndex((message) => holdsRequest(message, from))
    if (earlier < 0) break
    start = earlier
  }
  return messages.slice(start).filter((message) => message.role === 'user')
    .length
}

/** Whether the agent's work from here on belongs to this message. */
function opensTurn(message: UIMessage): boolean {
  return asksSomething(message) || takenOverBy(message) !== undefined
}

/** The message the agent worked on last. */
export function lastTurnOpener(
  messages: readonly UIMessage[],
): UIMessage | undefined {
  return messages.findLast(opensTurn)
}

/** What followed a message until the agent was given the next one. */
export function restOfTurn(
  messages: readonly UIMessage[],
  index: number,
): UIMessage[] {
  const rest = messages.slice(index + 1)
  const next = rest.findIndex(opensTurn)
  return next < 0 ? rest : rest.slice(0, next)
}

/** Where the request is that the message at `index` is about, or -1. */
function requestIndex(messages: readonly UIMessage[], index: number): number {
  let at = index
  for (;;) {
    const message = messages[at]
    if (!message || asksSomething(message)) return message ? at : -1
    const id = takenOverBy(message)
    const earlier = messages.slice(0, at)
    const target = earlier.findLastIndex((each) => requestIn(each).id === id)
    at = target < 0 ? earlier.findLastIndex(asksSomething) : target
  }
}

/** A request with what the user added to it, before and after, in order. */
function withAdditions(
  messages: readonly UIMessage[],
  request: UIMessage,
): UIMessage[] {
  const ids = new Set([requestIn(request).id])
  for (const message of messages.toReversed()) {
    const earlier = takenOverBy(message)
    if (earlier !== undefined && ids.has(requestIn(message).id)) {
      ids.add(earlier)
    }
  }
  for (const message of messages) {
    const earlier = takenOverBy(message)
    if (earlier !== undefined && ids.has(earlier)) {
      ids.add(requestIn(message).id)
    }
  }
  return messages.filter(
    (message) => asksSomething(message) && ids.has(requestIn(message).id),
  )
}

/**
 * What other agents did about a request, or about what was added to it, that
 * the agent trying again was not told. `knows`: it was given the request.
 * `later`: what else was said since. It may have been about the request too,
 * like an answer to "go on".
 */
export function workOfOthers(
  messages: readonly UIMessage[],
  { request }: Exclude<RetryPlan, { kind: 'new' | 'again' }>,
  own: readonly UIMessage[],
): { knows: boolean; work: UIMessage[]; later: UIMessage[] } {
  const about = new Set(withAdditions(messages, request))
  const ownIds = new Set(own.map((message) => message.id))
  let knows = false
  let work: UIMessage[] = []
  let later: UIMessage[] = []
  let isAbout = false
  const start = messages.indexOf(request)
  messages.forEach((message, index) => {
    if (opensTurn(message)) {
      const asked = messages[requestIndex(messages, index)]
      isAbout = asked !== undefined && about.has(asked)
      if (isAbout && ownIds.has(message.id)) {
        // What came before was in its history, or in this note.
        knows = true
        work = []
        later = []
      }
    }
    if (ownIds.has(message.id)) return
    if (isAbout) {
      if (isReply(message)) work.push(message)
    } else if (index > start && (isRequest(message) || isReply(message))) {
      later.push(message)
    }
  })
  return { knows, work, later: later.some(isReply) ? later : [] }
}

export type RetryPlan =
  /** The conversation does not have the message: it is a new one. */
  | { kind: 'new' }
  /** The message still has no reply, so it is sent again. */
  | { kind: 'again'; request: UIMessage }
  /** Its reply broke off. `note` asked to go on before and got no answer. */
  | {
      kind: 'continue'
      request: UIMessage
      note?: UIMessage
      /** What to name in the message to the agent, unless nothing came since. */
      name?: UIMessage[]
    }
  /**
   * It has no reply of its own, but a later request was answered. That may
   * have been "go on", or something added to it that an older version did not
   * record, so it may be done. `note` asked to check before and got no answer.
   */
  | {
      kind: 'unsure'
      request: UIMessage
      note?: UIMessage
      name: UIMessage[]
    }
  /** As far as the conversation shows, everything since has its reply. */
  | { kind: 'answered'; request: UIMessage; name: UIMessage[] }

/**
 * What Try again means for a conversation.
 *
 * A message it already has is never a new request. Its reply may have been
 * finished without the client knowing, and a message queued behind it failed,
 * so this looks for the last request since that has no reply or a broken one,
 * leaving out what another message took over. Without an id (an older client)
 * the message is the last request, if that has the same text.
 */
export function planRetry(
  messages: readonly UIMessage[],
  retried: Pick<ChatRequest, 'message' | 'messageId'>,
): RetryPlan {
  const { messageId } = retried
  const first =
    messageId === undefined
      ? messages.findLastIndex(asksSomething)
      : messages.findLastIndex(
          (message) =>
            asksSomething(message) && holdsRequest(message, messageId),
        )
  const request = messages[first]
  if (!request) return { kind: 'new' }
  if (messageId === undefined && requestIn(request).text !== retried.message) {
    return { kind: 'new' }
  }
  const settled = new Set<string>()
  for (let index = messages.length - 1; index >= first; index--) {
    const opener = messages[index]
    if (!opener || !opensTurn(opener)) continue
    const earlier = takenOverBy(opener)
    // A later try stands for this one too, not only for the message.
    const isReplaced = earlier !== undefined && settled.has(earlier)
    if (earlier !== undefined) settled.add(earlier)
    if (isReplaced || settled.has(requestIn(opener).id)) continue
    const since = restOfTurn(messages, index)
    if (asksSomething(opener) && !since.some(isReply)) {
      const mayBeDone = messages.slice(index).some(isReply)
      return mayBeDone
        ? {
            kind: 'unsure',
            request: opener,
            name: withAdditions(messages, opener),
          }
        : { kind: 'again', request: opener }
    }
    const last = [opener, ...since].findLast(
      (message) => isReply(message) || isServerNote(message),
    )
    const isNote = last !== undefined && isServerNote(last)
    if (!last || !(isNote || isBrokenReply(last))) continue
    const about = requestIndex(messages, index)
    const asked = messages[about]
    if (!asked) continue
    if (isNote && asksToCheck(messages, asked, last)) {
      return {
        kind: 'unsure',
        request: asked,
        note: last,
        name: withAdditions(messages, asked),
      }
    }
    const isLast = messages.every(
      (message, at) =>
        at <= about ||
        !opensTurn(message) ||
        requestIndex(messages, at) === about,
    )
    return {
      kind: 'continue',
      request: asked,
      ...(isNote && { note: last }),
      ...(!isLast && { name: withAdditions(messages, asked) }),
    }
  }
  return { kind: 'answered', request, name: withAdditions(messages, request) }
}

/** Whether a note to go on was about a request with no broken reply. */
function asksToCheck(
  messages: readonly UIMessage[],
  request: UIMessage,
  note: UIMessage,
): boolean {
  const metadata = note.metadata as Record<string, unknown> | undefined
  if (metadata?.turnContinued !== true) return false
  const about = messages.indexOf(request)
  const reply = messages.findLast(
    (message, index) =>
      isReply(message) &&
      requestIndex(
        messages,
        messages.slice(0, index).findLastIndex(opensTurn),
      ) === about,
  )
  return !reply || !isBrokenReply(reply)
}

/** Marks the reply of the turn that a message opened. False without one. */
export function markCutOff(messages: UIMessage[], openedBy: string): boolean {
  const start = messages.findIndex((message) => message.id === openedBy)
  const reply = start < 0 ? undefined : messages.slice(start).findLast(isReply)
  if (!reply) return false
  // In place: a model provider's own replies are known by the object.
  reply.metadata = {
    ...(reply.metadata as object | undefined),
    replyCutOff: true,
  } satisfies ReplyCutOffMetadata
  return true
}

function isBrokenReply(message: UIMessage): boolean {
  const metadata = message.metadata as Record<string, unknown> | undefined
  return metadata?.replyCutOff === true || metadata?.runAbandoned !== undefined
}

/** The message that tells the agent to go on, for a plan that is not new. */
export function continueMessage(
  plan: Extract<RetryPlan, { kind: 'continue' | 'unsure' | 'answered' }>,
): string {
  if (!plan.name) return CONTINUE_AFTER_FAILURE_MESSAGE
  const [first = '', ...added] = plan.name.map(
    (message) => `"${quoteRequest(requestIn(message).text)}"`,
  )
  const asked =
    added.length === 0
      ? first
      : `${first}\n\nThe user then added this, which counts where it differs: ${added.join(', then ')}`
  return plan.kind === 'continue'
    ? `Your reply to this earlier request was cut off, and the user asked you to try again: ${asked}\n\nIf that task was finished since, do none of it again and only say briefly what the result was. If it was not, continue it from where you stopped. Do not repeat what you already said or redo steps that already succeeded. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.`
    : `The user asked you to try again, because they may not have received all of your reply to this request: ${asked}\n\nIf that task is finished, do none of it again and only say briefly what the result was. If it is not, ${plan.kind === 'unsure' ? 'do it now, or ' : ''}continue from where you stopped. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.`
}

/** Message metadata on a note that tells what other agents said and did. */
export interface TellsMetadata {
  /** Ids of the messages it tells of, so that nothing tells of them again. */
  tells?: string[]
}

export function toldInNote(message: UIMessage): string[] {
  const { tells } = (message.metadata ?? {}) as TellsMetadata
  return Array.isArray(tells) ? tells : []
}

/** The ids of the messages that `handOverMessage` tells of. */
export function toldInHandOver(
  messages: readonly UIMessage[],
  plan: Exclude<RetryPlan, { kind: 'new' | 'again' }>,
  { work, later }: ReturnType<typeof workOfOthers>,
): string[] {
  return [...withAdditions(messages, plan.request), ...work, ...later].map(
    ({ id }) => id,
  )
}

/** How much of another agent's work, and of what followed, is told. */
const MAX_WORK_CHARS = 12_000
/** Long entries are shortened to this before any entry is left out. */
const MIN_ENTRY_CHARS = 400
const MAX_TOOL_INPUT_CHARS = 500

/**
 * The message that has an agent go on with what another one began. What tools
 * returned is left out, but for the user's answers: it may hold text of a page,
 * which must not reach the agent as the user's words.
 */
export function handOverMessage(
  messages: readonly UIMessage[],
  plan: Exclude<RetryPlan, { kind: 'new' | 'again' }>,
  { knows, work, later }: ReturnType<typeof workOfOthers>,
): string {
  const [first = '', ...added] = withAdditions(messages, plan.request).map(
    (message) => `"${requestIn(message).text.trim()}"`,
  )
  const told = shortened(work.flatMap(describeMessage))
  const saidLater = shortened(
    later.flatMap((message) =>
      message.role === 'user'
        ? [`The user wrote: "${typedText(message).trim()}"`]
        : describeMessage(message),
    ),
  )
  // Someone may have done it since, for example after "go on".
  const mayBeDone = plan.kind !== 'continue' || saidLater !== ''
  return [
    `The user asked ${knows ? 'you this before' : 'another agent this'}: ${first}`,
    ...(added.length > 0
      ? [
          `The user then added this, which counts where it differs: ${added.join(', then ')}`,
        ]
      : []),
    plan.kind === 'continue'
      ? 'The reply was cut off, and the user now asks you to try again.'
      : 'It may be finished, but the user may not have received all of the reply and now asks you to try again.',
    ...(told ? [`What another agent said and did:\n${told}`] : []),
    ...(!told && !knows
      ? [
          saidLater
            ? 'It got no reply of its own.'
            : 'Nothing is known about what the other agent did.',
        ]
      : []),
    ...(saidLater
      ? [
          `This followed in the chat${knows ? ' with another agent' : ''}. It may show that the task is done:\n${saidLater}`,
        ]
      : []),
    `${mayBeDone ? 'If the task is finished, do none of it again and only say briefly what the result was. If it is not, continue' : 'Continue'} from where the work stopped. Do not redo steps that already succeeded. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.`,
  ].join('\n\n')
}

/**
 * Entries that fit the limit. The proof that something was done may be in any
 * of them, so one long entry must not push the others out.
 */
function shortened(entries: string[]): string {
  let text = entries.join('\n')
  let limit = MAX_WORK_CHARS
  while (text.length > MAX_WORK_CHARS && limit > MIN_ENTRY_CHARS) {
    limit = Math.max(MIN_ENTRY_CHARS, limit / 2)
    text = entries.map((entry) => withoutMiddle(entry, limit)).join('\n')
  }
  return withoutMiddle(text, MAX_WORK_CHARS)
}

function withoutMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text
  const kept = `${text.slice(0, limit / 2)}\n(part left out)\n${text.slice(-limit / 2)}`
  return withoutHalfSigns(kept)
}

function describeMessage(message: UIMessage): string[] {
  const decided = new Map(
    decisionsInChat([message]).map(({ callId, line }) => [callId, line]),
  )
  return partsOf(message).flatMap((part) => {
    const line = isToolUIPart(part) && decided.get(part.toolCallId)
    return line ? [line] : describePart(part)
  })
}

function describePart(part: UIMessage['parts'][number]): string[] {
  if (part.type === 'text') {
    return part.text.trim() ? [`It said: ${part.text.trim()}`] : []
  }
  if (!isToolUIPart(part)) return []
  const input = JSON.stringify(part.input) ?? ''
  const shown =
    input.length > MAX_TOOL_INPUT_CHARS
      ? `${withoutHalfSigns(input.slice(0, MAX_TOOL_INPUT_CHARS))}…`
      : input
  return [`It used ${getToolName(part)} ${shown} (${toolOutcome(part)})`]
}

/** Recorded by the server itself for a call that was cut off. */
const CUT_OFF_ERRORS = [INTERRUPTED_TOOL_ERROR_TEXT, STOPPED_TOOL_ERROR_TEXT]

function toolOutcome(
  part: Extract<UIMessage['parts'][number], { toolCallId: string }>,
): string {
  if (part.state === 'output-available') {
    const output = part.output as { isError?: unknown } | null | undefined
    return output?.isError === true ? 'failed' : 'done'
  }
  return part.state === 'output-error' &&
    !CUT_OFF_ERRORS.includes(part.errorText ?? '')
    ? 'failed'
    : 'not known whether it was done'
}
