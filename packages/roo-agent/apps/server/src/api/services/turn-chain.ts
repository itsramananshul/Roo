/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * One run, several agent turns.
 *
 * A run can need more than one turn: a goal keeps re-entering the agent until
 * it is finished, and an instruction typed while a turn was busy (which an ACP
 * CLI cannot take mid-turn) becomes the next turn. Every turn is streamed into
 * the same run, so the panel keeps one live stream, Stop cancels whichever
 * turn is current, and nothing runs outside the run's abort signal.
 *
 * "Steer now" aborts only the current turn (its own signal, combined with the
 * run's). That turn then ends early, `next` takes the queued instruction as
 * the following turn's message, and the run carries on as one stream.
 */

import type { Browser } from '@roo/browser-core/browser'
import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'
import type { UIMessageChunk } from 'ai'
import type { BrowserContext, HydratedChatRequest } from '../types'
import { RepeatFilter } from './half-reply'
import {
  noteReplyContent,
  type ReplyContent,
  replyNotice,
} from './reply-notice'

/** A sentence that ends as a question, in any script; a URL's "?" does not. */
const ASKS = /[？؟](?![」』”’"'])|\?[*_)\]]*(?=\s|$)/

/** Whether a reply closes with a question, options listed below it or not. */
export function endsWithQuestion(reply: string): boolean {
  const lines = reply.split('\n').filter((line) => line.trim())
  const last = lines.findLast((line) => !/^\s*([-*•]|\d+[.)])\s/.test(line))
  return last !== undefined && ASKS.test(last)
}

/**
 * Endings where the task was not finished by the agent. "other" is any reason
 * the provider has no name for: an external agent's refusal or turn limit, or a
 * reply that broke off without one.
 */
const CUT_SHORT = new Set(['length', 'content-filter', 'error', 'other'])

/** Follows a turn's chunks to tell how it ended. */
class TurnEnding {
  /** Text since the last tool call. */
  reply = ''
  hasSteps = false
  private reason = ''
  private readonly content: ReplyContent = { hasText: false, hasOther: false }

  note(chunk: UIMessageChunk): void {
    noteReplyContent(this.content, chunk)
    if (chunk.type === 'text-delta') this.reply += chunk.delta
    else if (chunk.type === 'text-start') this.reply += '\n'
    else if (chunk.type.startsWith('tool-')) {
      this.reply = ''
      this.hasSteps = true
    } else if (chunk.type === 'file') this.reply += '[file]'
    else if (chunk.type === 'finish') this.reason = chunk.finishReason ?? ''
  }

  get open(): boolean {
    return CUT_SHORT.has(this.reason) || endsWithQuestion(this.reply)
  }

  get notice(): string | undefined {
    return replyNotice(this.content, this.reason)
  }

  /** The model stopped before it was done, by its own account or silently. */
  get unfinished(): TurnOutcome['unfinished'] {
    if (this.reason === 'length') return 'cut-off'
    if (this.reason !== 'stop' || this.reply.trim()) return undefined
    return this.hasSteps ? 'silent-after-steps' : 'empty'
  }
}

/** What a finished turn did, for deciding whether to start another. */
export interface TurnOutcome {
  /** Text or a tool call reached the user. */
  produced: boolean
  /** The turn reported an error chunk. */
  errored: boolean
  /**
   * The error chunk the chain held back because it may be retried. It reaches
   * the client only if `next` decides not to continue, which may reword it.
   */
  heldError?: UIMessageChunk
  /**
   * The turn ended without an error, but the task is still open: the reply
   * asks the user something, or the provider cut it short.
   */
  openEnded?: boolean
  /**
   * The reply hit the model's length limit, or there is none: no text at all,
   * or none after the last tool call.
   */
  unfinished?: 'cut-off' | 'empty' | 'silent-after-steps'
  /** The turn ended on a tool call that waits for the user, such as a connect card. */
  waitingForUser?: boolean
  /** What to tell the user about a reply that was cut off or is empty. */
  notice?: string
}

export interface ChainTurnOptions {
  /** True for an error worth retrying: it is held instead of forwarded. */
  holdError?: (errorText: string) => boolean
  /**
   * True once the user cut the current turn short with "steer now".
   *
   * Aborting a turn makes the AI SDK end it with an `abort` chunk, and a
   * provider or CLI cut off mid-request may report an `error` as well. Neither
   * is true of the run, which goes on with the user's new message: forwarded,
   * an `abort` reads as a stopped run and an `error` becomes an error card, a
   * failed turn, or a transient-error retry of the turn the user replaced. So
   * from then on both are dropped; what the turn produced before (text, tool
   * calls) still reaches the client.
   */
  interrupted?: () => boolean
  /** Sees every chunk of every turn, before it is forwarded or held back. */
  onChunk?: (chunk: UIMessageChunk) => void
}

/**
 * The next turn's message after a reply was cut off by a transient error. The
 * partial reply stays in history once; the agent continues after it.
 */
export const RESUME_AFTER_ERROR_MESSAGE =
  'Your previous reply was cut off by a temporary model provider error. Continue the task from where you stopped. Do not repeat what you already said or redo steps that already succeeded. If you cannot tell whether an action went through (a submission, a message, a purchase), check before repeating it.'

/** How often in a row Roo lets an unfinished reply go on by itself. */
export const UNFINISHED_REPLY_RETRIES = 2

/** The next turn's message after a reply that was cut off or came back empty. */
export function resumeUnfinishedMessage(
  unfinished: NonNullable<TurnOutcome['unfinished']>,
): string {
  return unfinished === 'cut-off'
    ? 'Your previous reply hit the length limit and was cut off. Go on exactly where it stopped, without repeating what you already said. If much is left, do it in smaller parts.'
    : 'Your previous reply was empty, so the user saw nothing. Continue the task from where you stopped, and do not redo steps that already succeeded. If the task is finished, say so in one short sentence.'
}

/** Told to the user when the agent stays silent after its last step. */
export const SILENT_AFTER_STEPS_NOTICE =
  'The model stopped without an answer. Send “continue” to let it go on.'

/**
 * Streams `first`, then each turn `next` returns, as one UI message stream.
 *
 * The client renders one stream as one assistant message, keyed by the id in
 * its `start` chunk. A second `start` with a fresh id makes it push another
 * copy of the message it already holds, so only the first turn's `start` is
 * forwarded. Each turn's `finish` is held back and only the last one is sent,
 * at the very end, so the client does not treat the run as over between turns.
 */
export function chainTurnStreams(
  first: ReadableStream<UIMessageChunk>,
  next: (
    outcome: TurnOutcome,
  ) =>
    | ReadableStream<UIMessageChunk>
    | undefined
    | Promise<ReadableStream<UIMessageChunk> | undefined>,
  describeError: (error: unknown) => string,
  options: ChainTurnOptions = {},
): ReadableStream<UIMessageChunk> {
  let reader = first.getReader()
  let startSent = false
  let finish: UIMessageChunk | undefined
  let outcome: TurnOutcome = { produced: false, errored: false }
  let cancelled = false
  let ending = new TurnEnding()
  // Of a turn that goes on from a broken reply.
  let repeats: RepeatFilter | undefined
  // The text the client can still add to.
  let openText: string | undefined
  const openToolCalls = new Set<string>()

  // Ends the run: a held error and any last error first, then the finish.
  const end = (
    controller: ReadableStreamDefaultController<UIMessageChunk>,
    ...last: Array<UIMessageChunk | undefined>
  ) => {
    for (const chunk of last) if (chunk) controller.enqueue(chunk)
    if (finish) controller.enqueue(finish)
    controller.close()
  }

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      while (true) {
        const result = await reader.read()
        if (!result.done) {
          const chunk = result.value
          ending.note(chunk)
          trackOpenToolCall(openToolCalls, chunk)
          options.onChunk?.(chunk)
          if (chunk.type === 'start') {
            if (startSent) continue
            startSent = true
          } else if (chunk.type === 'finish') {
            finish = chunk
            continue
          } else if (!recordChunk(chunk, outcome, options)) {
            continue
          }
          const shown = repeats ? repeats.pass(chunk) : [chunk]
          for (const part of shown) {
            if (part.type === 'text-start') openText = part.id
            else if (part.type === 'text-end' && part.id === openText) {
              openText = undefined
            } else if (part.type === 'finish-step') openText = undefined
            controller.enqueue(part)
          }
          if (shown.length === 0) continue
          return
        }

        reader.releaseLock()
        if (cancelled) return
        if (options.interrupted?.() && openToolCalls.size > 0) {
          for (const toolCallId of openToolCalls) {
            controller.enqueue({
              type: 'tool-output-error',
              toolCallId,
              errorText: STOPPED_TOOL_ERROR_TEXT,
            })
          }
          openToolCalls.clear()
        }
        if (!outcome.errored) {
          if (ending.open) outcome.openEnded = true
          outcome.unfinished = ending.unfinished
          outcome.notice = ending.notice
        }
        let following: ReadableStream<UIMessageChunk> | undefined
        try {
          // A synchronous "no further turn" ends the run without an extra
          // tick, so a finished run is settled as soon as its last chunk is.
          const decided = next(outcome)
          following = decided instanceof Promise ? await decided : decided
        } catch (error) {
          end(controller, outcome.heldError, {
            type: 'error',
            errorText: describeError(error),
          })
          return
        }
        if (cancelled) {
          await following?.cancel().catch(() => undefined)
          return
        }
        if (!following) {
          end(controller, outcome.heldError)
          return
        }
        repeats =
          outcome.heldError || outcome.unfinished === 'cut-off'
            ? new RepeatFilter(ending.reply, openText)
            : undefined
        reader = following.getReader()
        outcome = { produced: false, errored: false }
        ending = new TurnEnding()
      }
    },
    // Stop cancels the run's stream; the turn in flight must unwind with it,
    // so its own onFinish runs before the run is reported as settled.
    async cancel(reason) {
      cancelled = true
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

/**
 * Keeps track of the tool calls that have started and not finished, so an
 * interrupted turn can end them instead of leaving their steps spinning.
 */
function trackOpenToolCall(open: Set<string>, chunk: UIMessageChunk): void {
  switch (chunk.type) {
    case 'tool-input-start':
    case 'tool-input-available':
      open.add(chunk.toolCallId)
      break
    case 'tool-input-error':
      open.delete(chunk.toolCallId)
      break
    case 'tool-output-available':
      if (!chunk.preliminary) open.delete(chunk.toolCallId)
      break
    case 'tool-output-error':
    case 'tool-output-denied':
      open.delete(chunk.toolCallId)
      break
  }
}

/**
 * Notes what a mid-turn chunk says about the turn. False when the chunk is
 * held back: a retryable failure stays off the wire until `next` decides, so
 * a retried turn does not leave an error card behind it.
 */
function recordChunk(
  chunk: UIMessageChunk,
  outcome: TurnOutcome,
  options: ChainTurnOptions,
): boolean {
  if (
    (chunk.type === 'error' || chunk.type === 'abort') &&
    options.interrupted?.()
  ) {
    return false
  }
  if (chunk.type === 'start-step' && outcome.heldError) {
    // The request failed halfway through a tool call. The agent got that call
    // back as invalid and went on by itself, so there is nothing to retry.
    outcome.heldError = undefined
    outcome.errored = false
  }
  // It would close a text that the retried turn may still add to.
  if (chunk.type === 'finish-step' && outcome.heldError) return false
  if (chunk.type === 'error') {
    outcome.errored = true
    if (options.holdError?.(chunk.errorText)) {
      outcome.heldError = chunk
      return false
    }
  } else if (
    chunk.type === 'text-delta' ||
    chunk.type === 'tool-input-start' ||
    chunk.type === 'tool-input-available' ||
    chunk.type === 'tool-output-available'
  ) {
    outcome.produced = true
    if (
      chunk.type === 'tool-input-start' ||
      chunk.type === 'tool-input-available'
    ) {
      if (chunk.toolName === 'suggest_app_connection') {
        outcome.waitingForUser = true
      }
    }
  }
  return true
}

/**
 * The request for a turn the server starts on its own (goal continuation or
 * a queued instruction). Only the message is new: the original attachments,
 * selected text, and page snapshots belong to the turn the user sent, and
 * re-sending them would make the agent act on stale input.
 */
export function followUpRequest(
  request: HydratedChatRequest,
  message: string,
  browserContext: BrowserContext | undefined,
): HydratedChatRequest {
  return {
    ...request,
    message,
    attachments: undefined,
    selectedText: undefined,
    selectedTextTruncated: undefined,
    selectedTextTotalLength: undefined,
    selectedTextSource: undefined,
    goal: undefined,
    retry: undefined,
    messageId: undefined,
    browserContext,
  } as HydratedChatRequest
}

/** `context` once the user has written from another tab during the run. */
export function movedTo(
  context: BrowserContext | undefined,
  sentFrom: BrowserContext | undefined,
): BrowserContext | undefined {
  if (!sentFrom?.activeTab) return context
  const { windowId, activeTab } = sentFrom
  return { ...context, windowId, activeTab }
}

/**
 * The original browser context with its per-message parts removed and the
 * active tab's URL and title re-read from the browser when possible. Connected
 * MCP servers are kept: they select the agent's tool set, and dropping them
 * would rebuild the session.
 */
export async function refreshBrowserContext(
  browser: Partial<Pick<Browser, 'listPages'>>,
  context: BrowserContext | undefined,
): Promise<BrowserContext | undefined> {
  if (!context) return undefined
  const { selectedTabs: _selected, tabs: _tabs, ...rest } = context
  if (!context.activeTab) return rest
  const { page: _snapshot, ...activeTab } = context.activeTab
  let current: { url: string; title: string } | undefined
  try {
    current = (await browser.listPages?.())?.find(
      (page) => page.tabId === activeTab.id,
    )
  } catch {
    // Best effort: without a fresh read the tab keeps its last known URL.
  }
  return {
    ...rest,
    activeTab: current
      ? { ...activeTab, url: current.url, title: current.title }
      : activeTab,
  }
}
