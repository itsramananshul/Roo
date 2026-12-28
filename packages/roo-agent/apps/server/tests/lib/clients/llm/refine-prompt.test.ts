/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it, spyOn } from 'bun:test'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { refinePrompt } from '../../../../src/lib/clients/llm/refine-prompt'

interface StreamTextArgs {
  onError?: (event: { error: unknown }) => void
  abortSignal?: AbortSignal
}
type StreamFactory = (args: StreamTextArgs) => {
  textStream: AsyncIterable<string>
  finishReason?: PromiseLike<string>
}
type StreamTextFn = NonNullable<Parameters<typeof refinePrompt>[3]>

function streamOfChunks(chunks: string[]): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk
      }
    },
  }
}

function streamThatThrows(message: string): AsyncIterable<string> {
  return {
    // biome-ignore lint/correctness/useYield: iterator throws before yielding
    async *[Symbol.asyncIterator](): AsyncGenerator<string> {
      throw new Error(message)
    },
  }
}

function streamThatYieldsThenThrows(
  chunk: string,
  message: string,
): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      yield chunk
      throw new Error(message)
    },
  }
}

const BASE_CONFIG = {
  provider: LLM_PROVIDERS.OPENAI_COMPATIBLE,
  model: 'gpt-4o-mini',
  apiKey: 'sk-test',
  baseUrl: 'http://127.0.0.1:8098/v1',
} as const

const REQUEST = { prompt: 'draft a task', name: 'Morning brief' }

function streamTextFrom(factory: StreamFactory): StreamTextFn {
  return ((args: StreamTextArgs) => ({
    finishReason: Promise.resolve('stop'),
    ...factory(args),
  })) as unknown as StreamTextFn
}

function streamTextWith(
  textStream: AsyncIterable<string>,
  finishReason = 'stop',
): StreamTextFn {
  return streamTextFrom(() => ({
    textStream,
    finishReason: Promise.resolve(finishReason),
  }))
}

describe('refinePrompt', () => {
  it('tells the truth about what a scheduled task can ask', async () => {
    let system = ''
    await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextFrom((args) => {
        system = (args as { system?: string }).system ?? ''
        return { textStream: streamOfChunks(['ok']) }
      }),
    )
    expect(system).not.toMatch(/can't ask/)
    expect(system).toContain('only for what only they have')
    expect(system).toContain('24 hours')
  })

  it('returns success: false when the stream throws before yielding anything', async () => {
    const result = await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextWith(streamThatThrows('Failed to fetch (127.0.0.1:8098)')),
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('Failed to fetch')
    expect(result.refined).toBeUndefined()
  })

  it('returns success: false when the stream throws mid-stream after a partial chunk', async () => {
    const result = await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextWith(
        streamThatYieldsThenThrows('partial refinement', 'connection reset'),
      ),
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('connection reset')
    expect(result.refined).toBeUndefined()
  })

  it('returns success: false when the SDK invokes onError instead of throwing', async () => {
    const result = await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextFrom((args) => {
        queueMicrotask(() => {
          args.onError?.({
            error: new Error('AI_APICallError: Unauthorized (status 401)'),
          })
        })
        return { textStream: streamOfChunks([]) }
      }),
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('AI_APICallError')
    expect(result.message).toContain('401')
    expect(result.refined).toBeUndefined()
  })

  it('returns success: true with the refined prompt when the stream yields chunks', async () => {
    const result = await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextWith(
        streamOfChunks(['Open ', 'linkedin.com', ' and ', 'read']),
      ),
    )
    expect(result.success).toBe(true)
    expect(result.refined).toBe('Open linkedin.com and read')
    expect(result.message).toBeUndefined()
  })

  it("returns success: false with 'empty response' when the stream yields nothing and no error", async () => {
    const result = await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextWith(streamOfChunks([])),
    )
    expect(result.success).toBe(false)
    expect(result.message).toBe('Provider returned an empty response')
    expect(result.refined).toBeUndefined()
  })

  it("treats a whitespace-only response as 'empty response' (trim behavior)", async () => {
    const result = await refinePrompt(
      { ...BASE_CONFIG },
      REQUEST,
      undefined,
      streamTextWith(streamOfChunks(['   ', '\n\t', '  '])),
    )
    expect(result.success).toBe(false)
    expect(result.message).toBe('Provider returned an empty response')
  })

  it.each(['length', 'content-filter'])(
    'returns success: false when the model stops early with finishReason %s',
    async (finishReason) => {
      const result = await refinePrompt(
        { ...BASE_CONFIG },
        REQUEST,
        undefined,
        streamTextWith(
          streamOfChunks([
            'Open mail.example.com and list new messages. Do NOT',
          ]),
          finishReason,
        ),
      )
      expect(result.success).toBe(false)
      expect(result.message).toContain(finishReason)
      expect(result.refined).toBeUndefined()
    },
  )

  it('returns success: false when the time limit stops a partial rewrite', async () => {
    const controller = new AbortController()
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(
      controller.signal,
    )
    try {
      const result = await refinePrompt(
        { ...BASE_CONFIG },
        REQUEST,
        undefined,
        streamTextFrom(() => ({
          textStream: {
            async *[Symbol.asyncIterator]() {
              yield 'Open mail.example.com and list new messages. Do NOT'
              controller.abort()
            },
          },
        })),
      )
      expect(result.success).toBe(false)
      expect(result.message).toContain('timed out')
      expect(result.refined).toBeUndefined()
    } finally {
      timeout.mockRestore()
    }
  })

  it('returns success: false when the time limit passes before any text', async () => {
    const controller = new AbortController()
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(
      controller.signal,
    )
    try {
      const result = await refinePrompt(
        { ...BASE_CONFIG },
        REQUEST,
        undefined,
        streamTextFrom(() => {
          controller.abort()
          return { textStream: streamOfChunks([]) }
        }),
      )
      expect(result.success).toBe(false)
      expect(result.message).toContain('timed out')
      expect(result.message).not.toContain('empty response')
    } finally {
      timeout.mockRestore()
    }
  })
})
