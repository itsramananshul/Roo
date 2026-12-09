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
 */

import type { Browser } from '@roo/browser-core/browser'
import type { UIMessageChunk } from 'ai'
import type { BrowserContext, HydratedChatRequest } from '../types'

/** What a finished turn did, for deciding whether to start another. */
export interface TurnOutcome {
  /** Text or a tool call reached the user. */
  produced: boolean
  /** The turn reported an error chunk. */
  errored: boolean
}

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
): ReadableStream<UIMessageChunk> {
  let reader = first.getReader()
  let startSent = false
  let finish: UIMessageChunk | undefined
  let outcome: TurnOutcome = { produced: false, errored: false }
  let cancelled = false

  const end = (controller: ReadableStreamDefaultController<UIMessageChunk>) => {
    if (finish) controller.enqueue(finish)
    controller.close()
  }

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      while (true) {
        const result = await reader.read()
        if (!result.done) {
          const chunk = result.value
          if (chunk.type === 'start') {
            if (startSent) continue
            startSent = true
          } else if (chunk.type === 'finish') {
            finish = chunk
            continue
          } else if (chunk.type === 'error') {
            outcome.errored = true
          } else if (
            chunk.type === 'text-delta' ||
            chunk.type === 'tool-input-start' ||
            chunk.type === 'tool-input-available' ||
            chunk.type === 'tool-output-available'
          ) {
            outcome.produced = true
          }
          controller.enqueue(chunk)
          return
        }

        reader.releaseLock()
        if (cancelled) return
        let following: ReadableStream<UIMessageChunk> | undefined
        try {
          // A synchronous "no further turn" ends the run without an extra
          // tick, so a finished run is settled as soon as its last chunk is.
          const decided = next(outcome)
          following = decided instanceof Promise ? await decided : decided
        } catch (error) {
          controller.enqueue({ type: 'error', errorText: describeError(error) })
          end(controller)
          return
        }
        if (cancelled) {
          await following?.cancel().catch(() => undefined)
          return
        }
        if (!following) {
          end(controller)
          return
        }
        reader = following.getReader()
        outcome = { produced: false, errored: false }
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
    selectedTextSource: undefined,
    goal: undefined,
    browserContext,
  } as HydratedChatRequest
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
