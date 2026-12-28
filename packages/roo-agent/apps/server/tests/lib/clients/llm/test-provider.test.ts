/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { testProviderConnection } from '../../../../src/lib/clients/llm/test-provider'

interface StreamTextArgs {
  onError?: (event: { error: unknown }) => void
  onChunk?: (event: { chunk: { type: string } }) => void
}
type StreamFactory = (args: StreamTextArgs) => {
  textStream: AsyncIterable<string>
}
type StreamTextFn = NonNullable<Parameters<typeof testProviderConnection>[2]>

function streamOfChunks(chunks: string[]): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk
      }
    },
  }
}

function streamAfter(
  ready: Promise<unknown>,
  chunks: string[],
): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      await ready
      yield* chunks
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

function streamTextFrom(factory: StreamFactory): StreamTextFn {
  return ((args: StreamTextArgs) => factory(args)) as unknown as StreamTextFn
}

function streamTextWith(textStream: AsyncIterable<string>): StreamTextFn {
  return streamTextFrom(() => ({ textStream }))
}

describe('testProviderConnection', () => {
  it('returns success: false when the stream throws before yielding anything', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextWith(streamThatThrows('Failed to fetch (127.0.0.1:8098)')),
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('Failed to fetch')
    expect(result.message).toContain(`[${BASE_CONFIG.provider}]`)
  })

  it('returns success: false when the stream throws mid-stream after a partial chunk', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextWith(streamThatYieldsThenThrows('partial', 'connection reset')),
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('connection reset')
    expect(result.message).toContain(`[${BASE_CONFIG.provider}]`)
  })

  it('returns success: false when the SDK invokes onError instead of throwing (real-world: OpenAI 404 on custom baseUrl)', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextFrom((args) => {
        queueMicrotask(() => {
          args.onError?.({
            error: new Error(
              'AI_APICallError: Not Found (status 404) at https://api.openai.com/coolbro/responses',
            ),
          })
        })
        return { textStream: streamOfChunks([]) }
      }),
    )
    expect(result.success).toBe(false)
    expect(result.message).toContain('AI_APICallError')
    expect(result.message).toContain('404')
    expect(result.message).toContain(`[${BASE_CONFIG.provider}]`)
  })

  it('returns success: true with a response preview when the stream yields chunks', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextWith(streamOfChunks(['ok'])),
    )
    expect(result.success).toBe(true)
    expect(result.message).toContain('"ok"')
    expect(result.responseTime).toBeGreaterThanOrEqual(0)
  })

  it('returns success: true with a generic message when the stream yields no chunks and no error', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextWith(streamOfChunks([])),
    )
    expect(result.success).toBe(true)
    expect(result.message).toContain('Provider responded')
  })

  it('says it is still waiting, not failed, when no answer came in time', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextWith(streamAfter(Bun.sleep(60_000), [])),
      20,
    )
    expect(result.success).toBe(false)
    expect(result.waiting).toBe(true)
    expect(result.message).toContain('No answer yet')
    expect(result.message).toContain('may still be loading')
  })

  it('leaves a loading model loading: the request is not cancelled', async () => {
    // Ollama stops loading a model when the client that asked for it leaves.
    let cancelled = false
    let answer = () => {}
    const loaded = new Promise<void>((resolve) => {
      answer = resolve
    })
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        request.signal.addEventListener('abort', () => {
          cancelled = true
        })
        await loaded
        return new Response('data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    try {
      const result = await testProviderConnection(
        { ...BASE_CONFIG, baseUrl: `http://127.0.0.1:${server.port}/v1` },
        undefined,
        undefined,
        100,
      )
      expect(result.waiting).toBe(true)
      await Bun.sleep(100)
      expect(cancelled).toBe(false)
    } finally {
      answer()
      await server.stop(true)
    }
  })

  it('accepts a real server that is still thinking at the timeout', async () => {
    const thought = `data: ${JSON.stringify({
      id: 'x',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'm',
      choices: [
        { index: 0, delta: { reasoning_content: 'hm' }, finish_reason: null },
      ],
    })}\n\n`
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start: (controller) =>
              controller.enqueue(new TextEncoder().encode(thought)),
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    })
    try {
      const result = await testProviderConnection(
        { ...BASE_CONFIG, baseUrl: `http://127.0.0.1:${server.port}/v1` },
        undefined,
        undefined,
        500,
      )
      expect(result.success).toBe(true)
    } finally {
      await server.stop(true)
    }
  })

  it('reports a refused connection as failed, not as waiting', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() })
    const baseUrl = `http://127.0.0.1:${server.port}/v1`
    await server.stop(true)
    const result = await testProviderConnection({ ...BASE_CONFIG, baseUrl })
    expect(result.success).toBe(false)
    expect(result.waiting).toBeUndefined()
  }, 20_000)

  it.each([
    ['openai-compatible', 429, 'Rate limit reached', { 'retry-after': '30' }],
    ['anthropic', 429, 'Rate limit reached', { 'retry-after': '30' }],
    ['openai-compatible', 500, 'model crashed', {}],
  ] as const)(
    'reports an error answer from %s (%i) as failed, not as waiting',
    async (provider, status, message, headers) => {
      let requests = 0
      const server = Bun.serve({
        port: 0,
        fetch: () => {
          requests += 1
          return Response.json(
            { type: 'error', error: { type: 'error', message } },
            { status, headers },
          )
        },
      })
      try {
        const result = await testProviderConnection(
          {
            ...BASE_CONFIG,
            provider,
            apiKey: 'fake-key',
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
          },
          undefined,
          undefined,
          1_500,
        )
        expect(result.waiting).toBeUndefined()
        expect(result.success).toBe(false)
        expect(result.message).toBe(`[${provider}] ${message}`)
        expect(requests).toBe(1)
      } finally {
        await server.stop(true)
      }
    },
  )

  it('sends the settings a chat would send', async () => {
    const bodies: Record<string, unknown>[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>
        bodies.push(body)
        if (body.reasoning_effort) {
          return Response.json(
            { error: { message: "Unknown parameter: 'reasoning_effort'" } },
            { status: 400 },
          )
        }
        return new Response(
          'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const test = (config: object) =>
      testProviderConnection({
        ...BASE_CONFIG,
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        ...config,
      })
    try {
      // A chat answers here as well: it repeats without what is refused.
      expect((await test({ reasoningEffort: 'high' })).success).toBe(true)
      expect(bodies.map((body) => body.reasoning_effort)).toStrictEqual([
        'high',
        undefined,
      ])

      bodies.length = 0
      expect((await test({})).success).toBe(true)
      await test({ reasoningEffort: 'high', supportsReasoning: false })
      await test({ temperature: 0.2 })
      expect(
        bodies.map((body) => [body.reasoning_effort, body.temperature]),
      ).toStrictEqual([
        [undefined, undefined],
        [undefined, undefined],
        [undefined, 0.2],
      ])
    } finally {
      await server.stop(true)
    }
  })

  it('returns success: true when a slow model was still thinking at the timeout', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextFrom((args) => {
        args.onChunk?.({ chunk: { type: 'reasoning-delta' } })
        return { textStream: streamAfter(Bun.sleep(60_000), []) }
      }),
      20,
    )
    expect(result.success).toBe(true)
  })

  it('is still waiting when a provider only announced a text', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextFrom((args) => {
        args.onChunk?.({ chunk: { type: 'text-start' } })
        return { textStream: streamAfter(Bun.sleep(60_000), []) }
      }),
      20,
    )
    expect(result.waiting).toBe(true)
  })

  it('keeps only the latest unanswered test of a model open', async () => {
    const signals: Array<AbortSignal | undefined> = []
    const silent = streamTextFrom((args) => {
      signals.push((args as { abortSignal?: AbortSignal }).abortSignal)
      return { textStream: streamAfter(Bun.sleep(60_000), []) }
    })
    const test = (model: string) =>
      testProviderConnection({ ...BASE_CONFIG, model }, undefined, silent, 20)
    await test('slow-a')
    await test('slow-b')
    await test('slow-a')
    expect(signals.map((signal) => signal?.aborted)).toEqual([
      true,
      false,
      false,
    ])
  })

  it('truncates the response preview at 100 chars', async () => {
    const result = await testProviderConnection(
      { ...BASE_CONFIG },
      undefined,
      streamTextWith(streamOfChunks(['x'.repeat(200)])),
    )
    expect(result.success).toBe(true)
    expect(result.message).toContain(`${'x'.repeat(100)}...`)
  })
})
