/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { APICallError, InvalidPromptError } from '@ai-sdk/provider'
import {
  parseChatErrorEnvelope,
  serializeChatError,
} from '@roo/shared/schemas/chat-error'
import { toChatError } from '../../../src/agent/chat-error'
import {
  contextOverflow,
  namedLimit,
  shorterWindow,
  stillTooLong,
} from '../../../src/api/services/context-overflow'

/** The refusal of a provider, as the chat gets it. */
function refusal(message: string, statusCode = 400) {
  const error = new APICallError({
    message,
    url: 'https://model.test',
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify({ error: { message } }),
  })
  return contextOverflow(serializeChatError(toChatError(error)))
}

describe('a chat refused as too long', () => {
  it.each([
    [
      "This model's maximum context length is 128,000 tokens. However, your messages resulted in 130412 tokens.",
      128_000,
    ],
    [
      "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (5000 in the messages, 4000 in the completion).",
      8_192,
    ],
    ['prompt is too long: 210000 tokens > 200000 maximum', 200_000],
    [
      'input length and `max_tokens` exceed context limit: 190000 + 20000 > 200000',
      200_000,
    ],
    [
      'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
      1_048_576,
    ],
    [
      "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
      131_072,
    ],
    [
      'the request exceeds the available context size (4096 tokens), try increasing it',
      4_096,
    ],
    [
      'Prompt contains 40000 tokens, too large for model with 32768 maximum context length',
      32_768,
    ],
    ['prompt token count of 130000 exceeds the limit of 128000', 128_000],
    ['Input is too long for requested model.', undefined],
    ['Please reduce the length of the messages or completion.', undefined],
  ])('reads the limit in "%s"', (message, limit) => {
    const error = refusal(message)
    expect(error).toBeDefined()
    expect(error && namedLimit(error)).toBe(limit)
  })

  it('knows one request larger than the limit per minute, and a 500', () => {
    const perMinute = refusal(
      'Request too large for gpt-5 on tokens per min (TPM): Limit 30000, Requested 49000.',
      429,
    )
    expect(perMinute && namedLimit(perMinute)).toBe(30_000)
    expect(refusal('the request exceeds the context size', 500)).toBeDefined()
  })

  it('leaves other failures alone', () => {
    expect(refusal('Too many tokens, please wait before trying again.')).toBe(
      undefined,
    )
    expect(refusal('Rate limit reached for gpt-5', 429)).toBeUndefined()
    const broken = new InvalidPromptError({ prompt: '', message: 'broken' })
    expect(contextOverflow(serializeChatError(toChatError(broken)))).toBe(
      undefined,
    )
  })

  it('gets shorter every time, and ends', () => {
    for (const message of [
      'maximum context length is 90000 tokens',
      'maximum context length is 900000 tokens',
      'Input is too long',
    ]) {
      const error = refusal(message)
      if (!error) throw new Error(message)
      const windows = [200_000]
      for (let attempt = 0; attempt < 50; attempt++) {
        const last = windows.at(-1) as number
        const next = shorterWindow(error, last, 150_000, attempt)
        if (next === undefined) break
        expect(next).toBeLessThan(last)
        windows.push(next)
      }
      expect(windows.length).toBeLessThan(9)
      expect(windows.at(-1)).toBeLessThan(9_000)
      expect(parseChatErrorEnvelope(stillTooLong(error))?.message).toContain(
        'smaller parts',
      )
    }
  })
})
