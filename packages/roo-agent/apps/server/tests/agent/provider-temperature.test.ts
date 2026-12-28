import { afterEach, describe, expect, it } from 'bun:test'
import { streamText } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { hydrateChatProvider } from '../../src/api/services/chat-provider-config'
import type { ProviderRow } from '../../src/lib/db/schema'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function row(
  temperature: number,
  customConfig: string | null = null,
): ProviderRow {
  return {
    id: 'p1',
    kind: 'llm',
    type: 'openai-compatible',
    name: 'Local',
    modelId: 'm',
    reasoningEffort: null,
    isDefault: true,
    createdAt: 1,
    updatedAt: 2,
    baseUrl: 'http://127.0.0.1:1234/v1',
    headers: null,
    supportsImages: true,
    contextWindow: 8000,
    temperature,
    apiKey: 'fake-key',
    accessKeyId: null,
    secretAccessKey: null,
    sessionToken: null,
    resourceName: null,
    region: null,
    reasoningSummary: null,
    workingDirectory: null,
    customConfig,
  }
}

async function sentBody(
  temperature: number,
  refusal?: { status: number; message: string; times?: number },
  customConfig: string | null = null,
) {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    const isRefused = refusal?.times
      ? bodies.length <= refusal.times
      : body.temperature !== undefined
    if (refusal && isRefused) {
      return Response.json(
        { error: { message: refusal.message } },
        { status: refusal.status },
      )
    }
    return new Response(
      'data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  }) as typeof fetch

  const hydrated = await hydrateChatProvider(
    {
      conversationId: '00000000-0000-4000-8000-000000000001',
      message: 'hello',
      target: { type: 'browseros', providerId: 'p1' },
    } as never,
    {
      get: async (id) => (id === 'p1' ? row(temperature, customConfig) : null),
      getDefault: async () => row(temperature, customConfig),
    },
  )
  expect(hydrated.ok).toBe(true)
  if (!hydrated.ok) throw new Error(hydrated.error)

  const { model } = await createLanguageModel({
    ...hydrated.request,
    conversationId: '00000000-0000-4000-8000-000000000001',
  } as never)
  const ask = async () => {
    let failure: unknown
    const result = streamText({
      model,
      prompt: 'hi',
      maxRetries: 0,
      onError: ({ error }) => {
        failure = error
      },
    })
    await result.consumeStream()
    return failure
  }
  const failure = await ask()
  return {
    hydrated: hydrated.request,
    body: bodies[0] ?? {},
    bodies,
    failure,
    ask,
  }
}

describe('provider temperature', () => {
  it('carries a chosen temperature into the chat request', async () => {
    for (const temperature of [0, 1.7]) {
      const { hydrated, body } = await sentBody(temperature)
      expect(hydrated?.temperature).toBe(temperature)
      expect(body.temperature).toBe(temperature)
    }
  })

  it('answers without it when the model takes no temperature', async () => {
    const { bodies, failure, ask } = await sentBody(0.7, {
      status: 400,
      message: "Unsupported parameter: 'temperature' is not supported.",
    })
    expect(failure).toBeUndefined()
    expect(bodies.map((body) => body.temperature)).toStrictEqual([
      0.7,
      undefined,
    ])

    // The next step does not ask for the same refusal again.
    expect(await ask()).toBeUndefined()
    expect(bodies).toHaveLength(3)
    expect(bodies[2]?.temperature).toBeUndefined()
  })

  it('does not repeat a request that failed for another reason', async () => {
    for (const refusal of [
      { status: 400, message: 'Context too long' },
      { status: 429, message: 'Rate limit; temperature unchanged' },
    ]) {
      const { bodies, failure } = await sentBody(0.7, refusal)
      expect(bodies).toHaveLength(1)
      expect(failure).toBeDefined()
    }
  })

  it('keeps the temperature when an unrelated error only repeats the request', async () => {
    const { bodies, failure, ask } = await sentBody(0.7, {
      status: 400,
      message: 'Context too long in {"temperature":0.7}',
      times: 2,
    })
    expect(String(failure)).toContain('Context too long')
    expect(bodies.map((body) => body.temperature)).toStrictEqual([
      0.7,
      undefined,
    ])

    expect(await ask()).toBeUndefined()
    expect(bodies[2]?.temperature).toBe(0.7)
  })

  it('leaves the provider default alone for the unchanged form default', async () => {
    const { hydrated, body } = await sentBody(0.2)
    expect(hydrated?.temperature).toBeUndefined()
    expect(body.temperature).toBeUndefined()
  })

  it('sends the same 0.2 when the user chose it', async () => {
    const chosen = '{"chosen":["temperature"]}'
    const { hydrated, body } = await sentBody(0.2, undefined, chosen)
    expect(hydrated?.temperature).toBe(0.2)
    expect(body.temperature).toBe(0.2)
  })
})
