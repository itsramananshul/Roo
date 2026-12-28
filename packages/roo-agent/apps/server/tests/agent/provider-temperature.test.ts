import { afterEach, describe, expect, it } from 'bun:test'
import { streamText } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { hydrateChatProvider } from '../../src/api/services/chat-provider-config'
import type { ProviderRow } from '../../src/lib/db/schema'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function row(temperature: number): ProviderRow {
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
    customConfig: null,
  }
}

async function sentBody(temperature: number) {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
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
      get: async (id) => (id === 'p1' ? row(temperature) : null),
      getDefault: async () => row(temperature),
    },
  )
  expect(hydrated.ok).toBe(true)
  if (!hydrated.ok) return { hydrated: undefined, body: {} }

  const { model } = await createLanguageModel({
    ...hydrated.request,
    conversationId: '00000000-0000-4000-8000-000000000001',
  } as never)
  await streamText({ model, prompt: 'hi', maxRetries: 0 }).text
  return { hydrated: hydrated.request, body: bodies[0] ?? {} }
}

describe('provider temperature', () => {
  it('carries a chosen temperature into the chat request', async () => {
    for (const temperature of [0, 1.7]) {
      const { hydrated, body } = await sentBody(temperature)
      expect(hydrated?.temperature).toBe(temperature)
      expect(body.temperature).toBe(temperature)
    }
  })

  it('leaves the provider default alone for the unchanged form default', async () => {
    const { hydrated, body } = await sentBody(0.2)
    expect(hydrated?.temperature).toBeUndefined()
    expect(body.temperature).toBeUndefined()
  })
})
