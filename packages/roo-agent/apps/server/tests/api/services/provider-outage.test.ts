/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { APICallError } from '@ai-sdk/provider'
import { serializeChatError } from '@roo/shared/schemas/chat-error'
import { toChatError, waitNamedIn } from '../../../src/agent/chat-error'
import {
  OUTAGE_LIMITS,
  ProviderOutage,
  passingAgentFailure,
  passingFailure,
} from '../../../src/api/services/provider-outage'

const NOON = new Date(2026, 0, 1, 12, 0, 0).getTime()

/** An outage on a made-up clock, with the lines the user reads about it. */
function outage() {
  const lines: string[] = []
  const clock = {
    time: NOON,
    now: () => clock.time,
    sleepUntil: async (time: number, signal: AbortSignal) => {
      if (!signal.aborted) clock.time = time
    },
  }
  const waiting = new ProviderOutage((text) => {
    const at = lines.push(text) - 1
    return {
      add: (more) => {
        lines[at] += more
      },
      end: () => {
        lines[at] += '.'
      },
    }
  }, clock)
  const signal = new AbortController().signal
  const wait = (retryAfterSeconds?: number, isUnreachable = false) =>
    waiting.wait({ retryAfterSeconds, isUnreachable }, false, signal)
  return { waiting, clock, lines, wait }
}

function chatError(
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

describe('waiting for a provider', () => {
  it('keeps trying for some minutes, then gives up', async () => {
    const { clock, lines, wait } = outage()
    let tries = 0
    while (await wait()) tries++
    const minutes = (clock.time - NOON) / 60_000
    expect(minutes).toBeGreaterThanOrEqual(10)
    expect(minutes).toBeLessThanOrEqual(11)
    expect(tries).toBeLessThan(20)
    // One line, which got longer, and no second one after giving up.
    expect(lines).toHaveLength(1)
    expect(await wait()).toBe(false)
    expect(lines[0]).toStartWith(
      'The model provider is busy. Roo goes on by itself at 12:00, 12:01',
    )
  })

  it('starts anew after the computer slept', async () => {
    const lines: string[] = []
    let time = NOON
    const waits: number[] = []
    const waiting = new ProviderOutage(
      (text) => {
        lines.push(text)
        return { add: () => {}, end: () => {} }
      },
      {
        now: () => time,
        sleepUntil: async (until) => {
          waits.push((until - time) / 1000)
          time = until + (waits.length === 14 ? 8 * 60 * 60_000 : 0)
        },
      },
    )
    const { signal } = new AbortController()
    const failure = { isUnreachable: true }
    for (let tries = 0; tries < 17; tries++) {
      expect(await waiting.wait(failure, false, signal)).toBe(true)
    }
    // The network is seldom back at once, so it tries again soon.
    expect(waits.slice(12)).toEqual([60, 60, 1, 2, 4])
  })

  it('waits as long as the provider says, and says until when', async () => {
    const { clock, lines, wait, waiting } = outage()
    expect(await wait(65)).toBe(true)
    expect(clock.time - NOON).toBe(65_000)
    waiting.over()
    expect(lines).toEqual([
      'The model provider is busy. Roo goes on by itself at 12:01.',
    ])
    expect(await wait(30 * 60)).toBe(true)
    expect(clock.time - NOON).toBe(65_000 + 30 * 60_000)
    // A limit per day is not waited out.
    waiting.over()
    expect(await wait(OUTAGE_LIMITS.LONGEST_ASKED_MS / 1000 + 1)).toBe(false)
  })

  it('says nothing about a wait of a few seconds', async () => {
    const { lines, wait, waiting } = outage()
    expect(await wait()).toBe(true)
    expect(await wait()).toBe(true)
    waiting.over()
    expect(await wait(undefined, true)).toBe(true)
    expect(lines).toEqual([])
  })

  it('gives up soon on a model that does not run on this computer', async () => {
    const { clock, waiting } = outage()
    const { signal } = new AbortController()
    while (await waiting.wait({ isUnreachable: true }, true, signal)) {}
    expect(clock.time - NOON).toBeLessThan(40_000)
  })

  it('ends at once on Stop', async () => {
    const stop = new AbortController()
    const real = new ProviderOutage(() => undefined)
    const waiting = real.wait(
      { retryAfterSeconds: 600, isUnreachable: false },
      false,
      stop.signal,
    )
    const begun = Date.now()
    setTimeout(() => stop.abort(), 20)
    expect(await waiting).toBe(false)
    expect(Date.now() - begun).toBeLessThan(500)
  })
})

describe('which failures pass by themselves', () => {
  it('only those of the provider and the network', () => {
    const passes = [
      chatError('rate_limited', { retryAfterSeconds: 60 }),
      chatError('provider_unavailable'),
      chatError('connection_failed'),
      chatError('unknown', { message: 'terminated' }),
      chatError('unknown', { message: 'getaddrinfo ENOTFOUND no.invalid' }),
      chatError('unknown', { statusCode: 408 }),
    ]
    for (const text of passes) expect(passingFailure(text)).toBeDefined()
    expect(passingFailure(passes[0] ?? '')?.retryAfterSeconds).toBe(60)

    for (const text of [
      chatError('auth_failed'),
      chatError('quota_exceeded'),
      chatError('provider_config'),
      chatError('context_length'),
      chatError('content_filter'),
      // An invalid request is "unknown" with a 4xx: never retried.
      chatError('unknown', { statusCode: 400, message: 'timed out' }),
      chatError('unknown'),
      // Plain text is not the native envelope (ACP, a user stop).
      'Conversation stopped',
    ]) {
      expect([text, passingFailure(text)]).toEqual([text, undefined])
    }
  })

  it('for a coding agent only when its own retries are used up', () => {
    for (const text of [
      'API Error: 529 overloaded_error',
      'API Error: Repeated 529 Overloaded errors',
      'API Error: Connection error.',
      'API Error: Request timed out.',
      'exceeded retry limit, last status: 429 Too Many Requests',
      'stream disconnected before completion: error sending request',
      'Rate limit reached for gpt-5. Please try again in 20s.',
    ]) {
      expect([text, passingAgentFailure(text) !== undefined]).toEqual([
        text,
        true,
      ])
    }
    for (const text of [
      'Claude AI usage limit reached|1767225600',
      "You've hit your limit · resets 3pm",
      '5-hour limit reached. API Error: 429',
      'API Error: 401 Invalid API key',
      'API Error: 400 Your credit balance is too low',
      'Please log in. API Error: 500',
      'Claude Code stopped responding.',
      'The ACP agent failed to respond.',
    ]) {
      expect([text, passingAgentFailure(text)]).toEqual([text, undefined])
    }
  })

  it('reads how long to wait from the words of the error', () => {
    for (const [text, seconds] of [
      ['Rate limit reached. Please try again in 20s.', 20],
      ['Please try again in 6m0s.', 360],
      ['Please try again in 7m12.5s.', 433],
      ['Please try again in 1h2m3s', 3723],
      ['Please try again in 350ms', 1],
      ['try again in 2 minutes', 120],
      ['{"@type":"RetryInfo","retryDelay": "37s"}', 37],
      ['Please try again in a moment', undefined],
      ['Please try again later', undefined],
    ] as const) {
      expect([text, waitNamedIn(text)]).toEqual([text, seconds])
    }
    const google = new APICallError({
      message: 'Resource exhausted',
      url: 'https://model.test',
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders: {},
      responseBody: '{"error":{"details":[{"retryDelay":"37s"}]}}',
    })
    expect(toChatError(google).retryAfterSeconds).toBe(37)
  })
})
