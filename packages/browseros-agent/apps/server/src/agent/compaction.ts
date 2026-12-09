/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { AGENT_LIMITS } from '@browseros/shared/constants/limits'
import { type ModelMessage, pruneMessages } from 'ai'
import { logger } from '../lib/logger'
import { stripBinaryContent } from './compaction/content'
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
export function computeBudget(contextWindow: number): CompactionBudget {
  const window =
    Number.isFinite(contextWindow) && contextWindow >= 1
      ? Math.floor(contextWindow)
      : AGENT_LIMITS.DEFAULT_CONTEXT_WINDOW
  const reserve = Math.min(
    AGENT_LIMITS.COMPACTION_RESERVE_TOKENS,
    Math.floor(window * 0.5),
  )
  const overhead = Math.min(
    AGENT_LIMITS.COMPACTION_FIXED_OVERHEAD,
    Math.floor(window * 0.4),
  )
  return { contextWindow: window, threshold: window - reserve, overhead }
}

/**
 * Drops the oldest whole turns until the transcript fits, keeping the opening
 * user message and a protected recent tail.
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
): ModelMessage[] {
  if (messages.length <= 2) return messages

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

  if (start >= messages.length) {
    // Nothing fits, but the most recent exchange is the run's working memory:
    // keep the last message and the call that produced it rather than only the
    // opening request.
    const lastIndex = messages.length - 1
    const tailStart =
      messages[lastIndex]?.role === 'tool'
        ? Math.max(1, lastIndex - 1)
        : lastIndex
    if (tailStart <= 1) return [messages[0], messages[lastIndex]]
    return [messages[0], ...messages.slice(tailStart)]
  }
  if (start <= 1) return messages
  return [messages[0], ...messages.slice(start)]
}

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
  )
  const keepRecent = AGENT_LIMITS.COMPACTION_PRUNE_KEEP_RECENT_MESSAGES

  logger.info('Compaction configured', {
    contextWindow,
    threshold,
    overhead,
    keepRecentMessages: keepRecent,
  })

  return async ({
    messages,
    steps,
  }: {
    messages: ModelMessage[]
    steps: ReadonlyArray<StepWithUsage>
  }): Promise<{ messages: ModelMessage[] }> => {
    const currentTokens = getCurrentTokenCount(steps, messages, overhead)
    if (currentTokens <= threshold) {
      return { messages }
    }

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
    // A reported usage above the estimate means the real prompt is larger than
    // the transcript math suggests. It has to shrink even when the estimate
    // says it fits, or the provider rejects the request.
    const excess = Math.max(0, currentTokens - compactedTokens)
    if (compactedTokens <= threshold && excess === 0) {
      logger.info('Compacted context', {
        currentTokens,
        compactedTokens,
        threshold,
        before: messages.length,
        after: compacted.length,
      })
      return { messages: compacted }
    }

    // One fallback, in one move: drop the oldest whole turns while keeping the
    // opening message and the recent tail intact. Tool calls and their results
    // stay paired, and the run keeps the working memory it is mid-way through
    // using.
    // A reported usage above the estimate means the real prompt is larger than
    // the transcript math suggests. Lowering the budget by that excess is what
    // lets compaction converge on a run that is genuinely full.
    const floor = dropOldestTurns(compacted, threshold - excess, overhead)
    const floorTokens = estimateTotalTokens(floor, overhead)

    logger.warn('Compaction dropped oldest turns', {
      currentTokens,
      compactedTokens,
      clearedTokens: floorTokens,
      threshold,
      before: messages.length,
      after: floor.length,
      // A single message larger than the window cannot be shrunk by dropping
      // whole messages. Surfaced so an overflow is diagnosable rather than a
      // bare provider error.
      stillOverBudget: floorTokens > threshold,
    })

    return { messages: floor }
  }
}
