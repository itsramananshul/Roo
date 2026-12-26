/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { AGENT_LIMITS } from '@roo/shared/constants/limits'
import {
  type ModelMessage,
  pruneMessages,
  type ToolModelMessage,
  type ToolResultPart,
} from 'ai'
import { logger } from '../lib/logger'
import { stripBinaryContent } from './compaction/content'
import { CHARS_PER_TOKEN, textSize } from './compaction/text-size'
import {
  estimateTokens,
  estimateTotalTokens,
  getCurrentTokenCount,
  type StepWithUsage,
} from './compaction/tokens'

export type { StepWithUsage }
export { estimateTokens, estimateTotalTokens, getCurrentTokenCount }

export interface CompactionConfig {
  contextWindow: number
  /**
   * Estimated tokens of the system prompt and tool schemas actually sent.
   * Given for a request fitted to its window (see small-context.ts), where
   * the fixed allowance guessed far too low.
   */
  overheadTokens?: number
  /**
   * The same for a full request, whose tools can take 30,000 tokens and more.
   * Without it the fixed allowance is used.
   */
  fullRequestTokens?: number
}

export interface CompactionBudget {
  /** Context window actually used, after rejecting nonsense values. */
  contextWindow: number
  /** Compaction runs once the estimated prompt exceeds this. */
  threshold: number
  /** System prompt and tool schemas, which `prepareStep` cannot see. */
  overhead: number
}

/**
 * Derives the single trigger threshold from the context window.
 *
 * Reserve leaves room for the model's own response. It is capped at half the
 * window so small models are not left with a negative budget, and the overhead
 * allowance is capped alongside it so overhead alone can never exceed the
 * threshold and pin compaction on permanently.
 *
 * `contextWindowSize` arrives from the client as a bare optional number, so a
 * zero, a negative, a fraction, or a NaN can reach here and would otherwise
 * produce a threshold that every request exceeds. The bound is `>= 1` rather
 * than `> 0` because anything below one floors to zero.
 */
export function computeBudget(
  contextWindow: number,
  measuredOverhead?: number,
  fullRequestTokens?: number,
): CompactionBudget {
  const window =
    Number.isFinite(contextWindow) && contextWindow >= 1
      ? Math.floor(contextWindow)
      : AGENT_LIMITS.DEFAULT_CONTEXT_WINDOW
  // A small local model (an 8K Ollama model, say). Its system prompt and tool
  // schemas take most of the window, about 5,400 of 8,192 tokens measured,
  // where the 40% allowance assumed 3,276; and holding half the window back
  // for one step's reply left the page nothing. Budget from what is actually
  // sent, and hold back an eighth for the reply.
  if (measuredOverhead !== undefined && Number.isFinite(measuredOverhead)) {
    return {
      contextWindow: window,
      threshold: window - Math.max(512, Math.floor(window / 8)),
      overhead: Math.max(0, Math.ceil(measuredOverhead)),
    }
  }
  const reserve = Math.min(
    AGENT_LIMITS.COMPACTION_RESERVE_TOKENS,
    Math.floor(window * 0.5),
  )
  const overhead =
    fullRequestTokens ??
    Math.min(AGENT_LIMITS.COMPACTION_FIXED_OVERHEAD, Math.floor(window * 0.4))
  return { contextWindow: window, threshold: window - reserve, overhead }
}

/**
 * The text parts of the message that opened the running turn, taken from its
 * first step, where that message is the last one the user sent.
 */
function openingTexts(messages: ModelMessage[]): string[] {
  return userTexts(messages.findLast((message) => message.role === 'user'))
}

function userTexts(message: ModelMessage | undefined): string[] {
  if (message?.role !== 'user') return []
  if (typeof message.content === 'string') return [message.content]
  return message.content.flatMap((part) =>
    part.type === 'text' ? [part.text] : [],
  )
}

/**
 * Where that message is in a later step's transcript. Instructions typed since
 * then, and pictures of tool results, can follow it as user messages too, or
 * have been joined to it.
 */
function findOpening(messages: ModelMessage[], opening: string[]): number {
  if (opening.length === 0) return 0
  const index = messages.findLastIndex((message) => {
    const texts = userTexts(message)
    return opening.every((text) => texts.includes(text))
  })
  return Math.max(0, index)
}

/**
 * Drops the oldest whole turns until the transcript fits, keeping the message
 * that opened the running turn (at `opening`) and a protected recent tail. The
 * chat's first message stays only while everything from the running turn does.
 *
 * Tool exchanges are the run's working memory: which refs it read, what a page
 * returned, what it already clicked. Clearing them (as an older fallback did)
 * makes the agent forget the task mid-flight and start over, so this never
 * splits a tool call from its results and never removes the tail. It drops
 * from the oldest end only, which is the part the model no longer needs.
 *
 * Per-message estimates are summed rather than measured across the whole list,
 * which rounds up on every message. Erring high is the safe direction here.
 */
function dropOldestTurns(
  messages: ModelMessage[],
  threshold: number,
  overhead: number,
  opening: number,
): ModelMessage[] {
  if (messages.length <= 2) return messages

  // Earlier turns go first, the chat's first message with them.
  const turn = messages.slice(opening)
  if (opening > 0 && estimateTotalTokens(turn, overhead) > threshold)
    return dropOldestTurns(turn, threshold, overhead, 0)

  const costs = messages.map((message) => estimateTokens([message]))
  let budget = threshold - overhead - costs[0]
  let start = messages.length

  for (let i = messages.length - 1; i >= 1; i--) {
    if (costs[i] > budget) break
    budget -= costs[i]
    start = i
  }

  // A tool result without its call is a broken transcript, so a window that
  // starts on one is pulled back to the assistant message that issued it. If
  // that call does not fit, the whole group is dropped instead.
  if (start > 1 && messages[start]?.role === 'tool') {
    let callIndex = start - 1
    while (callIndex >= 1 && messages[callIndex]?.role === 'tool')
      callIndex -= 1
    const callCost = costs[callIndex] ?? 0
    if (callCost <= budget) {
      start = callIndex
      budget -= callCost
    } else {
      let end = start
      while (end < messages.length && messages[end]?.role === 'tool') end += 1
      start = end
    }
  }

  if (opening > 0 && start > opening) return turn
  if (start >= messages.length) {
    // Nothing fits, but the most recent exchange is the run's working memory:
    // keep the last message and the call that produced it rather than only the
    // opening request. A trailing tool result is walked back to the call that
    // issued it, so the tail is never an orphaned result, even when that call
    // sits right after the opening message.
    let tailStart = messages.length - 1
    while (tailStart > 1 && messages[tailStart]?.role === 'tool') tailStart -= 1
    return [messages[0], ...messages.slice(tailStart)]
  }
  if (start <= 1) return messages
  return [messages[0], ...messages.slice(start)]
}

/** Tool results never trimmed below this many characters. */
const MIN_TRIMMED_RESULT_CHARS = 400

/**
 * Last resort once whole turns cannot be dropped any further: shortens the
 * largest tool results, keeping their start, until the estimate fits. The
 * alternative is sending a prompt the provider refuses outright ("the prompt
 * is longer than the context length"), which ends the run.
 */
export function trimToolResultsToFit(
  messages: ModelMessage[],
  budget: number,
  overhead: number,
): ModelMessage[] {
  let excessChars =
    (estimateTotalTokens(messages, overhead) - budget) * CHARS_PER_TOKEN
  if (excessChars <= 0) return messages

  const texts: Array<{
    message: number
    part: number
    item: number
    length: number
    /** Its size in the estimate for each of its characters. */
    density: number
  }> = []
  messages.forEach((message, m) => {
    if (m === 0 || message.role !== 'tool') return
    message.content.forEach((part, p) => {
      if (part.type !== 'tool-result') return
      const output = part.output
      if (output.type === 'text' || output.type === 'error-text') {
        texts.push({
          message: m,
          part: p,
          item: -1,
          length: output.value.length,
          density: densityOf(output.value),
        })
      } else if (output.type === 'content') {
        output.value.forEach((item, i) => {
          if (item.type === 'text')
            texts.push({
              message: m,
              part: p,
              item: i,
              length: item.text.length,
              density: densityOf(item.text),
            })
        })
      }
    })
  })
  texts.sort((a, b) => b.length - a.length)

  const result = messages.map((message) =>
    message.role === 'tool'
      ? { ...message, content: message.content.map((part) => ({ ...part })) }
      : message,
  ) as ModelMessage[]
  for (const text of texts) {
    if (excessChars <= 0) break
    const cut = Math.min(
      Math.ceil(excessChars / text.density) + TRIM_NOTE_CHARS,
      text.length - MIN_TRIMMED_RESULT_CHARS,
    )
    if (cut <= TRIM_NOTE_CHARS) continue
    const trim = (value: string) =>
      `${value.slice(0, value.length - cut)}\n[${cut} characters cut to fit this model's context window. Use find or read on part of the page for the rest.]`
    const part = (result[text.message] as ToolModelMessage).content[
      text.part
    ] as ToolResultPart
    const output = part.output
    if (output.type === 'text' || output.type === 'error-text') {
      part.output = { ...output, value: trim(output.value) }
    } else if (output.type === 'content') {
      part.output = {
        ...output,
        value: output.value.map((item, i) =>
          i === text.item && item.type === 'text'
            ? { ...item, text: trim(item.text) }
            : item,
        ),
      }
    }
    excessChars -= (cut - TRIM_NOTE_CHARS) * text.density
  }
  return result
}

function densityOf(text: string): number {
  return textSize(text) / Math.max(1, text.length)
}

/** Rough length of the note a trimmed result ends with. */
const TRIM_NOTE_CHARS = 120

/**
 * Builds the `prepareStep` callback that keeps a run inside its context window.
 *
 * The policy is deliberately small, following the AI SDK's compaction guide:
 * one trigger threshold, one compaction path, one deterministic fallback.
 *
 * The system prompt is never at risk here. It reaches the model as the agent's
 * `instructions`, which `prepareStep` receives separately from `messages` and
 * which this callback never returns, so it carries through every compaction
 * untouched. It is only relevant to the token math, where it is accounted for
 * as overhead.
 */
export function createCompactionPrepareStep(
  userConfig?: Partial<CompactionConfig>,
) {
  const { contextWindow, threshold, overhead } = computeBudget(
    userConfig?.contextWindow ?? AGENT_LIMITS.DEFAULT_CONTEXT_WINDOW,
    userConfig?.overheadTokens,
    userConfig?.fullRequestTokens,
  )
  const keepRecent = AGENT_LIMITS.COMPACTION_PRUNE_KEEP_RECENT_MESSAGES

  logger.info('Compaction configured', {
    contextWindow,
    threshold,
    overhead,
    keepRecentMessages: keepRecent,
  })

  // One agent works on one turn at a time.
  let opening: string[] = []
  // The estimate of the prompt sent last, and how far the provider's count ran
  // above it. A turn starts without a count of its own, so it uses the ratio of
  // the turn before.
  let sentTokens = 0
  let undercount = 1

  return async ({
    messages,
    steps,
  }: {
    messages: ModelMessage[]
    steps: ReadonlyArray<StepWithUsage>
  }): Promise<{ messages: ModelMessage[] }> => {
    const send = (prompt: ModelMessage[]) => {
      sentTokens = estimateTotalTokens(prompt, overhead)
      return { messages: prompt }
    }
    if (steps.length === 0) opening = openingTexts(messages)
    const lastInput = steps.at(-1)?.usage?.inputTokens
    if (lastInput && sentTokens > 0)
      undercount = Math.max(1, lastInput / sentTokens)

    // Two readings of the same prompt. The SDK carries the messages this
    // callback returns into the next step (`stepMessagesForNextStep` in AI SDK
    // v7), so the last step's reported usage describes the prompt these
    // messages were built from, plus whatever arrived since. Triggering on the
    // larger of the two keeps the decision safe even if that ever stops being
    // true: a usage reading taken from an earlier, already-compacted prompt
    // cannot hide an uncompacted transcript, because the estimate still sees it.
    const estimatedTokens = estimateTotalTokens(messages, overhead)
    const reportedTokens =
      steps.length === 0
        ? Math.ceil(estimatedTokens * undercount)
        : getCurrentTokenCount(steps, messages, overhead)
    const currentTokens = Math.max(estimatedTokens, reportedTokens)
    if (currentTokens <= threshold) {
      return send(messages)
    }

    // How far the provider's count runs above the estimate for this same,
    // uncompacted transcript: tool schemas larger than the overhead allowance,
    // or text that tokenizes denser than the estimate assumes. The same gap
    // applies to any compacted form, so the estimate has to land that much
    // under the threshold. It is measured against `messages`, never against
    // the compacted list: that difference is what pruning saved, and treating
    // savings as excess is what once collapsed every compaction to a floor.
    // At the start of a turn `messages` is the whole chat, of which a part is
    // sent, so there the gap is taken from what fits.
    const excess =
      steps.length === 0
        ? threshold - Math.floor(threshold / undercount)
        : Math.max(0, reportedTokens - estimatedTokens)
    const budget = threshold - excess

    // One path: drop binary payloads, then let the SDK prune reasoning and the
    // older tool call/result/approval chunks. Pruning through the SDK is what
    // keeps tool calls paired with their results.
    const compacted = pruneMessages({
      messages: stripBinaryContent(messages),
      reasoning: 'all',
      toolCalls: `before-last-${keepRecent}-messages`,
      emptyMessages: 'remove',
    })

    const compactedTokens = estimateTotalTokens(compacted, overhead)
    if (compactedTokens <= budget) {
      logger.info('Compacted context', {
        currentTokens,
        compactedTokens,
        excess,
        threshold,
        before: messages.length,
        after: compacted.length,
      })
      return send(compacted)
    }

    // One fallback, in one move: drop the oldest whole turns while keeping the
    // turn's opening message and the recent tail intact. Tool calls and their
    // results stay paired, and the run keeps the working memory it is mid-way
    // through using.
    // Only reached when pruning alone does not fit, and it drops the fewest
    // oldest messages that make the rest fit.
    const dropped = dropOldestTurns(
      compacted,
      budget,
      overhead,
      findOpening(compacted, opening),
    )
    // A single result bigger than what is left (a long page snapshot on an
    // 8K model) cannot be dropped without losing the step it belongs to, so
    // it is shortened instead.
    const floor =
      estimateTotalTokens(dropped, overhead) > budget
        ? trimToolResultsToFit(dropped, budget, overhead)
        : dropped
    const floorTokens = estimateTotalTokens(floor, overhead)

    logger.warn('Compaction dropped oldest turns', {
      currentTokens,
      compactedTokens,
      clearedTokens: floorTokens,
      excess,
      threshold,
      before: messages.length,
      after: floor.length,
      // A single message larger than the window cannot be shrunk by dropping
      // whole messages. Surfaced so an overflow is diagnosable rather than a
      // bare provider error.
      stillOverBudget: floorTokens > budget,
    })

    return send(floor)
  }
}
