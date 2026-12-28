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
import {
  CHARS_PER_TOKEN,
  cutForWeight,
  textWeight,
} from './compaction/text-weight'
import {
  estimateTokens,
  estimateTotalTokens,
  getCurrentTokenCount,
  type StepWithUsage,
} from './compaction/tokens'
import { isToolResultMediaMessage } from './message-normalization'
import { withoutReasoning } from './message-validation'
import {
  decisionNote,
  decisionsInPrompt,
  takeDecisionNote,
  withDecisionNote,
  writtenInPrompt,
} from './user-decisions'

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
  /**
   * How many user messages at the end of a turn's first prompt it works on:
   * its own and those it goes on from (after a provider error, a "steer now").
   */
  turnMessages?: () => number
  /** Whether a user message was written by Roo, to go on with a task. */
  isRooNote?: (text: string) => boolean
  /** Told how many tokens each request is thought to take. */
  onSend?: (tokens: number) => void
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
 * Where each group of user messages starts. Two in a row count as one, because
 * they are joined before the next step.
 */
function userTurnStarts(messages: ModelMessage[]): number[] {
  return messages.flatMap((message, index) =>
    message.role === 'user' && messages[index - 1]?.role !== 'user'
      ? [index]
      : [],
  )
}

/** The place of a user message in a pruned copy, which keeps all of them. */
function indexAfterPruning(
  messages: ModelMessage[],
  pruned: ModelMessage[],
  index: number,
): number {
  let before = messages
    .slice(0, index)
    .filter((message) => message.role === 'user').length
  return Math.max(
    0,
    pruned.findIndex((message) => message.role === 'user' && before-- === 0),
  )
}

/**
 * Drops the oldest whole turns until the transcript fits, keeping what the
 * user asked for and a protected recent tail.
 *
 * Tool exchanges are the run's working memory: which refs it read, what a page
 * returned, what it already clicked. Clearing them (as an older fallback did)
 * makes the agent forget the task mid-flight and start over, so this never
 * splits a tool call from its results and never removes the tail. It drops
 * from the oldest end only, which is the part the model no longer needs.
 *
 * The user messages of the current turn (the one that opened it at `turnStart`
 * and instructions sent while it runs) are never dropped. The chat's opening
 * message stays too unless it is huge; a line says when all between is gone, or
 * the old request would read like one to work on.
 */
function dropOldestTurns(
  messages: ModelMessage[],
  threshold: number,
  overhead: number,
  turnStart: number,
): ModelMessage[] {
  if (messages.length <= 2) return messages

  const budget = threshold - overhead
  // Leaves headroom, so the next page read does not cut the history again and
  // break the provider's prompt cache on almost every step. The latest step
  // comes first: it stays as long as it fits at all.
  const latestStep = messages.findLastIndex(
    (message) => message.role === 'assistant',
  )
  const tailStart = (anchor: number) => {
    const roomy = Math.floor(budget * DROP_TARGET_RATIO)
    const start = recentTailStart(messages, roomy, kept, anchor)
    return start > latestStep
      ? recentTailStart(messages, budget, kept, anchor)
      : start
  }
  const opening = messages[0]
  const kept = new Set<number>()
  if (turnStart === 0 || estimateTokens([opening]) <= budget / 2) kept.add(0)
  kept.add(turnStart)
  // Newest first, and not without end: a run can go on for hundreds of notes.
  let room = budget / 4
  for (let i = messages.length - 1; i > turnStart; i--) {
    const message = messages[i]
    if (message.role !== 'user' || isToolResultMediaMessage(message)) continue
    room -= estimateTokens([message])
    if (room < 0) break
    kept.add(i)
  }
  if (kept.has(0)) {
    const start = tailStart(0)
    if (start <= 1) return messages
    if (start < turnStart) return [opening, ...messages.slice(start)]
  }
  const start = tailStart(turnStart)
  const current = messages.filter(
    (_, index) => index >= start || (index > 0 && kept.has(index)),
  )
  if (!kept.has(0)) return current
  return turnStart > 1 ? [opening, LEFT_OUT, ...current] : [opening, ...current]
}

/** Dropping turns goes down to this share of the room messages have. */
const DROP_TARGET_RATIO = 0.7

/** Stands for the replies and steps between the opening message and now. */
const LEFT_OUT: ModelMessage = {
  role: 'assistant',
  content: [
    {
      type: 'text',
      text: '[My replies and steps since the message above were left out to save space. What follows is the current request.]',
    },
  ],
}

/**
 * Where the longest recent tail that fits starts, after `anchor`. The messages
 * in `kept` stay in any case, so they are paid for first.
 *
 * Per-message estimates are summed rather than measured across the whole list,
 * which rounds up on every message. Erring high is the safe direction here.
 */
function recentTailStart(
  messages: ModelMessage[],
  available: number,
  kept: ReadonlySet<number>,
  anchor: number,
): number {
  const costs = messages.map((message) => estimateTokens([message]))
  let budget = available
  for (const index of kept) budget -= costs[index]
  let start = messages.length

  for (let i = messages.length - 1; i > anchor; i--) {
    const cost = kept.has(i) ? 0 : costs[i]
    if (cost > budget) break
    budget -= cost
    start = i
  }

  // A tool result without its call is a broken transcript, so a window that
  // starts on one is pulled back to the assistant message that issued it. If
  // that call does not fit, the whole group is dropped instead.
  if (start > anchor + 1 && messages[start]?.role === 'tool') {
    let callIndex = start - 1
    while (callIndex > anchor && messages[callIndex]?.role === 'tool')
      callIndex -= 1
    const callCost = costs[callIndex] ?? 0
    if (callCost <= budget) {
      start = callIndex
    } else {
      while (start < messages.length && messages[start]?.role === 'tool')
        start += 1
    }
  }

  if (start >= messages.length) {
    // Nothing fits, but the most recent exchange is the run's working memory:
    // keep the last message and the call that produced it rather than only the
    // opening request. A trailing tool result is walked back to the call that
    // issued it, so the tail is never an orphaned result, even when that call
    // sits right after the opening message.
    start = messages.length - 1
    while (start > anchor + 1 && messages[start]?.role === 'tool') start -= 1
  }
  return start
}

/** What the user decided may take this share of the room messages have. */
const DECISIONS_RATIO = 0.15

/**
 * Notes what the user answered, refused and wrote in the messages that a
 * shortening leaves out. `noteFor` compares with `after`, what is left of
 * `pruned`, a copy of the prompt that still has every user message. The turn
 * begins at `turnStart` of the prompt.
 */
function decisionKeeper(
  prompt: ModelMessage[],
  turnStart: number,
  isRooNote: (text: string) => boolean,
  room: number,
) {
  const earlier: string[] = []
  const before = prompt.map((message) => {
    if (message.role !== 'user') return message
    const { message: own, lines } = takeDecisionNote(message)
    earlier.push(...lines)
    return own
  })
  const answers = decisionsInPrompt(before)
  const maxChars = Math.max(0, room * DECISIONS_RATIO) * CHARS_PER_TOKEN

  const noteFor = (pruned: ModelMessage[], after: ModelMessage[]) => {
    const calls = new Set(
      after.flatMap((message) =>
        typeof message.content === 'string'
          ? []
          : message.content.flatMap((part) =>
              part.type === 'tool-result' ? [part.toolCallId] : [],
            ),
      ),
    )
    const prunedUsers = pruned.filter((message) => message.role === 'user')
    const written = before
      .flatMap((message, at) => (message.role === 'user' ? [at] : []))
      .filter((at, nth) => {
        const copy = prunedUsers[nth]
        return !after.includes(copy) && !isToolResultMediaMessage(before[at])
      })
      .flatMap((at) => writtenInPrompt(before, at, at > turnStart, isRooNote))
    const left = [
      ...answers.filter(({ callId }) => !callId || !calls.has(callId)),
      ...written,
    ].sort((a, b) => a.at - b.at)
    return decisionNote([...earlier, ...left.map(({ line }) => line)], maxChars)
  }
  return { before, noteFor }
}

/** `messages` with the note in front of the request being worked on. */
function putNote(
  messages: ModelMessage[],
  note: string,
  opener: number,
): ModelMessage[] {
  return messages.map((message, index) =>
    index === opener && message.role === 'user'
      ? withDecisionNote(message, note)
      : message,
  )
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
  let excess =
    (estimateTotalTokens(messages, overhead) - budget) * CHARS_PER_TOKEN
  if (excess <= 0) return messages

  const texts: Array<{
    message: number
    part: number
    item: number
    text: string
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
          text: output.value,
        })
      } else if (output.type === 'content') {
        output.value.forEach((item, i) => {
          if (item.type === 'text')
            texts.push({
              message: m,
              part: p,
              item: i,
              text: item.text,
            })
        })
      }
    })
  })
  const weights = new Map(texts.map((entry) => [entry, textWeight(entry.text)]))
  texts.sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0))

  const result = messages.map((message) =>
    message.role === 'tool'
      ? { ...message, content: message.content.map((part) => ({ ...part })) }
      : message,
  ) as ModelMessage[]
  for (const text of texts) {
    if (excess <= 0) break
    const { cut, freed } = cutForWeight(
      text.text,
      excess + TRIM_NOTE_CHARS,
      text.text.length - MIN_TRIMMED_RESULT_CHARS,
    )
    if (freed <= TRIM_NOTE_CHARS) continue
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
    excess -= freed - TRIM_NOTE_CHARS
  }
  return result
}

/**
 * Shortens messages that never got an answer. They are joined with the current
 * request at `opener`, so one that was itself too long for the model would make
 * every further request too long. The last `current` texts are what the turn
 * works on and stay whole.
 */
function trimUnanswered(
  messages: ModelMessage[],
  opener: number,
  current: number,
  budget: number,
  overhead: number,
): ModelMessage[] {
  const message = messages[opener]
  if (message?.role !== 'user' || typeof message.content === 'string')
    return messages
  const texts = message.content.filter((part) => part.type === 'text')
  const earlier = new Set(texts.slice(0, -current))
  let excess =
    (estimateTotalTokens(messages, overhead) - budget) * CHARS_PER_TOKEN
  const content = message.content.map((part) => {
    if (part.type !== 'text' || !earlier.has(part) || excess <= 0) return part
    const { cut, freed } = cutForWeight(
      part.text,
      excess + TRIM_NOTE_CHARS,
      part.text.length - MIN_TRIMMED_RESULT_CHARS,
    )
    if (freed <= TRIM_NOTE_CHARS) return part
    excess -= freed - TRIM_NOTE_CHARS
    return {
      ...part,
      text: `${part.text.slice(0, part.text.length - cut)}\n[${cut} characters of this earlier message were cut to fit this model's context window.]`,
    }
  })
  return messages.with(opener, { ...message, content })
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

  // Which group of user messages opened the current turn. A turn's first step
  // ends on them; its later steps start from what this callback returned.
  let currentTurn = 0
  const turnOf = (messages: ModelMessage[], index: number) =>
    userTurnStarts(messages).filter((start) => start <= index).length - 1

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
      userConfig?.onSend?.(Math.ceil(sentTokens * undercount))
      return { messages: prompt }
    }
    const lastInput = steps.at(-1)?.usage?.inputTokens
    if (lastInput && sentTokens > 0)
      undercount = Math.max(1, lastInput / sentTokens)

    if (steps.length === 0) {
      const requests = messages.flatMap((message, index) =>
        message.role === 'user' && !isToolResultMediaMessage(message)
          ? [index]
          : [],
      )
      const count = Math.max(1, userConfig?.turnMessages?.() ?? 1)
      currentTurn = turnOf(messages, requests.at(-count) ?? 0)
    }
    const turnStart = userTurnStarts(messages)[currentTurn] ?? 0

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
    // What the user attached in the current turn stays: it is what they ask
    // about. So does what arrived after the last reply: a screenshot the model
    // has not seen yet.
    // Reasoning goes first, by our own rule: the SDK's would leave replies
    // pointing at it (see withoutReasoning).
    const unseenStart =
      messages.findLastIndex((message) => message.role === 'assistant') + 1
    const { before, noteFor } = decisionKeeper(
      messages,
      turnStart,
      userConfig?.isRooNote ?? (() => false),
      budget - overhead,
    )
    const compacted = pruneMessages({
      messages: stripBinaryContent(
        before,
        (message, index) =>
          index >= unseenStart ||
          (index >= turnStart &&
            message.role === 'user' &&
            !isToolResultMediaMessage(message)),
      ).map((message) =>
        message.role === 'assistant' && typeof message.content !== 'string'
          ? { ...message, content: withoutReasoning(message.content) }
          : message,
      ),
      reasoning: 'all',
      toolCalls: `before-last-${keepRecent}-messages`,
      emptyMessages: 'remove',
    })

    const opener = indexAfterPruning(messages, compacted, turnStart)
    const pruned = putNote(compacted, noteFor(compacted, compacted), opener)
    const compactedTokens = estimateTotalTokens(pruned, overhead)
    if (compactedTokens <= budget) {
      logger.info('Compacted context', {
        currentTokens,
        compactedTokens,
        excess,
        threshold,
        before: messages.length,
        after: compacted.length,
      })
      currentTurn = turnOf(compacted, opener)
      return send(pruned)
    }

    // One fallback, in one move: drop the oldest whole turns while keeping the
    // opening message and the recent tail intact. Tool calls and their results
    // stay paired, and the run keeps the working memory it is mid-way through
    // using.
    // Only reached when pruning alone does not fit.
    // The longest the note can get, as if everything was dropped.
    const noteTokens = estimateTokens([
      { role: 'user', content: noteFor(compacted, []) },
    ])
    const room = budget - noteTokens
    const dropped = dropOldestTurns(compacted, room, overhead, opener)
    const keptOpener = dropped.indexOf(compacted[opener])
    currentTurn = turnOf(dropped, keptOpener)
    // A single result bigger than what is left (a long page snapshot on an
    // 8K model) cannot be dropped without losing the step it belongs to, so
    // it is shortened instead.
    let kept = dropped
    let floor = trimToolResultsToFit(kept, room, overhead)
    if (estimateTotalTokens(floor, overhead) > room) {
      floor = trimUnanswered(
        floor,
        keptOpener,
        Math.max(1, userConfig?.turnMessages?.() ?? 1),
        room,
        overhead,
      )
      kept = dropped.with(keptOpener, floor[keptOpener])
    }
    // Attachments go last, when nothing else makes the request fit.
    if (estimateTotalTokens(floor, overhead) > room)
      floor = trimToolResultsToFit(stripBinaryContent(kept), room, overhead)
    floor = putNote(floor, noteFor(compacted, dropped), keptOpener)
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
