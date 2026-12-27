/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { serializeChatError } from '@roo/shared/schemas/chat-error'
import type { UIMessageChunk } from 'ai'
import {
  chainTurnStreams,
  endsWithQuestion,
  followUpRequest,
  isTransientTurnError,
  refreshBrowserContext,
  TURN_RETRY_LIMITS,
  turnRetryDelayMs,
} from '../../../src/api/services/turn-chain'

function turn(text: string): ReadableStream<UIMessageChunk> {
  const id = crypto.randomUUID()
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start', messageId: id })
      controller.enqueue({ type: 'text-start', id })
      controller.enqueue({ type: 'text-delta', id, delta: text })
      controller.enqueue({ type: 'text-end', id })
      controller.enqueue({ type: 'finish', finishReason: 'stop' })
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const chunks: UIMessageChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('endsWithQuestion', () => {
  it('finds a reply that waits for the user', () => {
    for (const reply of [
      'Found two reports. Which one?',
      'Which one? Reply with a number.',
      '**Which one?**',
      'Which one?\n\n1. May\n2. June\n',
      'どの月ですか？番号で答えてください。',
    ]) {
      expect([reply, endsWithQuestion(reply)]).toEqual([reply, true])
    }
  })

  it('is not misled by addresses, titles or an earlier question', () => {
    for (const reply of [
      '',
      'Done.',
      'Opened https://site.test/?month=5',
      'Archived the mail "Are you coming?"',
      'What was wrong? The filter.\nIt is fixed now.',
    ]) {
      expect([reply, endsWithQuestion(reply)]).toEqual([reply, false])
    }
  })
})

describe('chainTurnStreams', () => {
  it('streams several turns as one message: first start, last finish', async () => {
    let turns = 1
    const chunks = await collect(
      chainTurnStreams(
        turn('one'),
        () => (turns++ < 3 ? turn(`turn ${turns}`) : undefined),
        String,
      ),
    )
    expect(chunks.filter((c) => c.type === 'start')).toHaveLength(1)
    expect(chunks[0]?.type).toBe('start')
    expect(chunks.filter((c) => c.type === 'finish')).toHaveLength(1)
    expect(chunks.at(-1)?.type).toBe('finish')
    expect(chunks.filter((c) => c.type === 'text-delta')).toHaveLength(3)
  })

  it('reports what each turn did', async () => {
    const outcomes: unknown[] = []
    await collect(
      chainTurnStreams(
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: 'error', errorText: 'rate limited' })
            controller.close()
          },
        }),
        (outcome) => {
          outcomes.push(outcome)
          return undefined
        },
        String,
      ),
    )
    expect(outcomes).toEqual([{ produced: false, errored: true }])
  })

  it('keeps waitingForUser after a later tool call in the same turn', async () => {
    const outcomes: Array<{ waitingForUser?: boolean }> = []
    await collect(
      chainTurnStreams(
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: 'start', messageId: 'm' })
            controller.enqueue({
              type: 'tool-input-start',
              toolCallId: 'card',
              toolName: 'suggest_app_connection',
            })
            controller.enqueue({
              type: 'tool-input-start',
              toolCallId: 'other',
              toolName: 'navigate_page',
            })
            controller.enqueue({ type: 'finish', finishReason: 'stop' })
            controller.close()
          },
        }),
        (outcome) => {
          outcomes.push(outcome)
          return undefined
        },
        String,
      ),
    )
    expect(outcomes[0]?.waitingForUser).toBe(true)
  })

  it('turns a failure to start the next turn into an error chunk', async () => {
    const chunks = await collect(
      chainTurnStreams(
        turn('one'),
        async () => {
          throw new Error('agent busy')
        },
        (error) => (error as Error).message,
      ),
    )
    expect(chunks.at(-2)).toEqual({ type: 'error', errorText: 'agent busy' })
    expect(chunks.at(-1)?.type).toBe('finish')
  })

  it('cancels the turn in flight, and waits for it, when the run is cancelled', async () => {
    const events: string[] = []
    const inner = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start', messageId: 'm' })
      },
      async cancel() {
        await new Promise((resolve) => setTimeout(resolve, 5))
        events.push('inner cancelled')
      },
    })
    let nextCalled = false
    const chained = chainTurnStreams(
      inner,
      () => {
        nextCalled = true
        return undefined
      },
      String,
    )
    const reader = chained.getReader()
    await reader.read()
    await reader.cancel('stop')
    events.push('run cancelled')
    expect(events).toEqual(['inner cancelled', 'run cancelled'])
    expect(nextCalled).toBe(false)
  })
})

function failingTurn(errorText: string): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: 'start', messageId: crypto.randomUUID() })
      controller.enqueue({ type: 'error', errorText })
      controller.enqueue({ type: 'finish', finishReason: 'error' })
      controller.close()
    },
  })
}

function envelope(
  code: Parameters<typeof serializeChatError>[0]['code'],
  extra: Partial<Parameters<typeof serializeChatError>[0]> = {},
): string {
  return serializeChatError({
    code,
    title: 'title',
    message: 'message',
    retryable: true,
    ...extra,
  })
}

describe('transient turn errors', () => {
  it('holds a retryable error back while the next turn retries it', async () => {
    const overloaded = envelope('provider_unavailable', { statusCode: 529 })
    let attempts = 0
    const chunks = await collect(
      chainTurnStreams(
        failingTurn(overloaded),
        (outcome) => {
          if (!outcome.heldError) return undefined
          expect(outcome.heldError).toEqual({
            type: 'error',
            errorText: overloaded,
          })
          attempts += 1
          return turn('recovered')
        },
        String,
        { holdError: isTransientTurnError },
      ),
    )
    expect(attempts).toBe(1)
    // No error card for the attempt that was retried, one start, one finish.
    expect(chunks.filter((c) => c.type === 'error')).toEqual([])
    expect(chunks.filter((c) => c.type === 'start')).toHaveLength(1)
    expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'stop' })
  })

  it('releases the held error when the run does not retry', async () => {
    const limited = envelope('rate_limited', { statusCode: 429 })
    const chunks = await collect(
      chainTurnStreams(failingTurn(limited), () => undefined, String, {
        holdError: isTransientTurnError,
      }),
    )
    expect(chunks.map((c) => c.type)).toEqual(['start', 'error', 'finish'])
  })

  it('forwards errors it is not asked to hold, as before', async () => {
    const outcomes: unknown[] = []
    const auth = envelope('auth_failed', { statusCode: 401, retryable: false })
    const chunks = await collect(
      chainTurnStreams(
        failingTurn(auth),
        (outcome) => {
          outcomes.push(outcome)
          return undefined
        },
        String,
        { holdError: isTransientTurnError },
      ),
    )
    expect(outcomes).toEqual([{ produced: false, errored: true }])
    expect(chunks.map((c) => c.type)).toEqual(['start', 'error', 'finish'])
  })

  it('classifies only passing provider and network failures as transient', () => {
    expect(isTransientTurnError(envelope('rate_limited'))).toBe(true)
    expect(isTransientTurnError(envelope('provider_unavailable'))).toBe(true)
    expect(isTransientTurnError(envelope('connection_failed'))).toBe(true)
    expect(
      isTransientTurnError(envelope('unknown', { message: 'terminated' })),
    ).toBe(true)
    expect(
      isTransientTurnError(
        envelope('unknown', {
          message: 'getaddrinfo ENOTFOUND no-such-host.invalid',
        }),
      ),
    ).toBe(true)
    expect(isTransientTurnError(envelope('unknown', { statusCode: 408 }))).toBe(
      true,
    )

    expect(isTransientTurnError(envelope('auth_failed'))).toBe(false)
    expect(isTransientTurnError(envelope('provider_config'))).toBe(false)
    expect(isTransientTurnError(envelope('context_length'))).toBe(false)
    expect(isTransientTurnError(envelope('content_filter'))).toBe(false)
    // An invalid request is "unknown" with a 4xx: never retried.
    expect(
      isTransientTurnError(
        envelope('unknown', { statusCode: 400, message: 'timed out' }),
      ),
    ).toBe(false)
    expect(isTransientTurnError(envelope('unknown'))).toBe(false)
    // Plain text is not the native envelope (ACP, a user stop).
    expect(isTransientTurnError('Conversation stopped')).toBe(false)
    // A provider asking for a long pause is reported, not waited out.
    expect(
      isTransientTurnError(envelope('rate_limited', { retryAfterSeconds: 60 })),
    ).toBe(false)
  })

  it('backs off exponentially within a small bound', () => {
    expect(turnRetryDelayMs(0)).toBe(1_000)
    expect(turnRetryDelayMs(1)).toBe(2_000)
    expect(turnRetryDelayMs(2)).toBe(4_000)
    expect(turnRetryDelayMs(0, 3)).toBe(3_000)
    expect(turnRetryDelayMs(0, 30)).toBeUndefined()
    expect(TURN_RETRY_LIMITS.MAX_RETRIES).toBeLessThanOrEqual(3)
  })
})

describe('interrupted turns (steer now)', () => {
  /** A turn that streams some text, then is cut off like an aborted turn. */
  function cutOffTurn(interrupt: () => void): ReadableStream<UIMessageChunk> {
    const id = crypto.randomUUID()
    return new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start', messageId: id })
        controller.enqueue({ type: 'text-start', id })
        controller.enqueue({ type: 'text-delta', id, delta: 'partial' })
        interrupt()
        // What a provider cut off mid-request may report, then the SDK's own
        // abort marker.
        controller.enqueue({
          type: 'error',
          errorText: envelope('connection_failed', { message: 'terminated' }),
        })
        controller.enqueue({ type: 'abort' })
        controller.close()
      },
    })
  }

  it('continues with the next turn without an error card, abort marker or retry', async () => {
    let interrupted = false
    const outcomes: unknown[] = []
    const chunks = await collect(
      chainTurnStreams(
        cutOffTurn(() => {
          interrupted = true
        }),
        (outcome) => {
          outcomes.push(outcome)
          interrupted = false
          return outcomes.length === 1 ? turn('switched account') : undefined
        },
        String,
        { holdError: isTransientTurnError, interrupted: () => interrupted },
      ),
    )

    // Nothing held, nothing failed: the chain was free to start the next turn
    // with the queued instruction instead of retrying the replaced one.
    expect(outcomes[0]).toEqual({ produced: true, errored: false })
    expect(chunks.filter((c) => c.type === 'error')).toEqual([])
    expect(chunks.filter((c) => c.type === 'abort')).toEqual([])
    expect(chunks.filter((c) => c.type === 'start')).toHaveLength(1)
    expect(chunks.filter((c) => c.type === 'finish')).toHaveLength(1)
    // The partial reply of the interrupted turn is still shown.
    expect(
      chunks
        .filter((c) => c.type === 'text-delta')
        .map((c) => (c as { delta: string }).delta),
    ).toEqual(['partial', 'switched account'])
  })

  it('ends an open tool call of the interrupted turn as stopped', async () => {
    let interrupted = false
    const withOpenTool = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start', messageId: 'm' })
        controller.enqueue({
          type: 'tool-input-start',
          toolCallId: 'slow',
          toolName: 'navigate',
        })
        controller.enqueue({
          type: 'tool-input-available',
          toolCallId: 'slow',
          toolName: 'navigate',
          input: { url: 'https://slow.test' },
        })
        interrupted = true
        controller.enqueue({ type: 'abort' })
        controller.close()
      },
    })
    let nextCalls = 0
    const chunks = await collect(
      chainTurnStreams(
        withOpenTool,
        () => {
          interrupted = false
          nextCalls += 1
          return nextCalls === 1 ? turn('opened b.test') : undefined
        },
        String,
        { interrupted: () => interrupted },
      ),
    )
    const closed = chunks.filter((c) => c.type === 'tool-output-error')
    expect(closed).toEqual([
      {
        type: 'tool-output-error',
        toolCallId: 'slow',
        errorText: 'Stopped by the user before this tool finished.',
      },
    ])
    expect(chunks.at(-1)?.type).toBe('finish')
  })

  /** A turn that streams a tool chunk, is interrupted and ends. */
  function turnWithTool(
    chunks: UIMessageChunk[],
    onCut: () => void,
  ): ReadableStream<UIMessageChunk> {
    return new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start', messageId: 'm' })
        for (const chunk of chunks) controller.enqueue(chunk)
        onCut()
        controller.enqueue({ type: 'abort' })
        controller.close()
      },
    })
  }

  it('does not turn a denied tool call into a stopped one', async () => {
    let interrupted = false
    const chunks = await collect(
      chainTurnStreams(
        turnWithTool(
          [
            {
              type: 'tool-input-available',
              toolCallId: 'denied',
              toolName: 'pay',
              input: {},
            },
            { type: 'tool-output-denied', toolCallId: 'denied' },
          ],
          () => {
            interrupted = true
          },
        ),
        () => undefined,
        String,
        { interrupted: () => interrupted },
      ),
    )
    expect(chunks.filter((c) => c.type === 'tool-output-error')).toEqual([])
  })

  it('keeps a preliminary tool output open until it is interrupted', async () => {
    let interrupted = false
    const chunks = await collect(
      chainTurnStreams(
        turnWithTool(
          [
            {
              type: 'tool-input-available',
              toolCallId: 'streaming',
              toolName: 'read',
              input: {},
            },
            {
              type: 'tool-output-available',
              toolCallId: 'streaming',
              output: { partial: true },
              preliminary: true,
            },
          ],
          () => {
            interrupted = true
          },
        ),
        () => undefined,
        String,
        { interrupted: () => interrupted },
      ),
    )
    expect(chunks.find((c) => c.type === 'tool-output-error')).toMatchObject({
      type: 'tool-output-error',
      toolCallId: 'streaming',
    })
  })

  it('forwards errors and aborts of a turn that was not interrupted', async () => {
    const outcomes: unknown[] = []
    const chunks = await collect(
      chainTurnStreams(
        cutOffTurn(() => {}),
        (outcome) => {
          outcomes.push(outcome)
          return undefined
        },
        String,
        { interrupted: () => false },
      ),
    )
    expect(chunks.map((c) => c.type)).toContain('error')
    expect(chunks.map((c) => c.type)).toContain('abort')
    expect(outcomes[0]).toMatchObject({ errored: true })
  })
})

describe('follow-up requests', () => {
  it('drops the original attachments, selection and goal', () => {
    const next = followUpRequest(
      {
        conversationId: 'c',
        message: 'original',
        target: { type: 'browseros' },
        attachments: [{ mediaType: 'text/plain', data: 'x', name: 'a.txt' }],
        selectedText: 'old',
        selectedTextSource: { url: 'https://a', title: 'A' },
        goal: 'set once',
      } as never,
      'next instruction',
      undefined,
    )
    expect(next).toMatchObject({ message: 'next instruction' })
    expect(next.attachments).toBeUndefined()
    expect(next.selectedText).toBeUndefined()
    expect(next.selectedTextSource).toBeUndefined()
    expect(next.goal).toBeUndefined()
  })

  it('re-reads the active tab and drops per-message page snapshots', async () => {
    const context = await refreshBrowserContext(
      {
        listPages: async () =>
          [{ tabId: 5, url: 'https://new', title: 'New' }] as never,
      },
      {
        windowId: 1,
        enabledMcpServers: ['slack'],
        activeTab: {
          id: 5,
          url: 'https://old',
          title: 'Old',
          page: { url: 'https://old', title: 'Old', headings: [], text: 'x' },
        },
        selectedTabs: [{ id: 9 }],
        tabs: [{ id: 10 }],
      },
    )
    expect(context).toEqual({
      windowId: 1,
      enabledMcpServers: ['slack'],
      activeTab: { id: 5, url: 'https://new', title: 'New' },
    })
  })

  it('keeps the last known tab when the browser cannot be read', async () => {
    const context = await refreshBrowserContext(
      {
        listPages: async () => {
          throw new Error('cdp down')
        },
      },
      { activeTab: { id: 5, url: 'https://old', title: 'Old' } },
    )
    expect(context?.activeTab).toEqual({
      id: 5,
      url: 'https://old',
      title: 'Old',
    })
  })
})
