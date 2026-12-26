import { describe, expect, it } from 'bun:test'
import type { LLMProvider } from '@roo/shared/schemas/llm'
import { generateText } from 'ai'
import { createLanguageModel } from '../../../src/agent/provider-factory'
import { fetchProviderModelIds } from '../../../src/lib/providers/provider-models'

type Call = { url: string; headers: Record<string, string> }

function stubFetch(status: number, body: unknown, calls: Call[] = []) {
  return async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> })
    return new Response(JSON.stringify(body), { status })
  }
}

const base = { baseUrl: null, apiKey: null, headers: null }

describe('fetchProviderModelIds', () => {
  it('reads an OpenAI-style list with the saved key and headers', async () => {
    const calls: Call[] = []
    const result = await fetchProviderModelIds(
      {
        ...base,
        type: 'openai-compatible',
        baseUrl: 'http://localhost:9999/v1/',
        apiKey: 'sk-test',
        headers: { 'X-Org': 'a' },
      },
      stubFetch(
        200,
        { data: [{ id: 'm1' }, { id: 'm2' }, { nope: 1 }] },
        calls,
      ),
    )
    expect(result).toEqual({ status: 'refreshed', modelIds: ['m1', 'm2'] })
    expect(calls[0]?.url).toBe('http://localhost:9999/v1/models')
    expect(calls[0]?.headers).toMatchObject({
      Authorization: 'Bearer sk-test',
      'X-Org': 'a',
    })
  })

  it('uses documented defaults and each API shape', async () => {
    const calls: Call[] = []
    const google = await fetchProviderModelIds(
      { ...base, type: 'google', apiKey: 'g' },
      stubFetch(200, { models: [{ name: 'models/gemini-x' }] }, calls),
    )
    expect(google).toEqual({ status: 'refreshed', modelIds: ['gemini-x'] })
    expect(calls[0]?.url).toStartWith(
      'https://generativelanguage.googleapis.com/v1beta/models',
    )
    expect(calls[0]?.headers['x-goog-api-key']).toBe('g')

    await fetchProviderModelIds(
      { ...base, type: 'anthropic', apiKey: 'a' },
      stubFetch(200, { data: [] }, calls),
    )
    expect(calls[1]?.url).toStartWith('https://api.anthropic.com/v1/models')
    expect(calls[1]?.headers).toMatchObject({
      'x-api-key': 'a',
      'anthropic-version': '2023-06-01',
    })
  })

  it('reports providers without a list as catalog, not failure', async () => {
    const result = await fetchProviderModelIds(
      { ...base, type: 'chatgpt-pro' },
      stubFetch(500, {}),
    )
    expect(result.status).toBe('catalog')
  })

  it('throws a short reason on refusal or missing base URL', async () => {
    await expect(
      fetchProviderModelIds(
        { ...base, type: 'openai', apiKey: 'bad' },
        stubFetch(401, {}),
      ),
    ).rejects.toThrow('refused the saved credential (401)')
    await expect(
      fetchProviderModelIds({ ...base, type: 'ollama' }, stubFetch(200, {})),
    ).rejects.toThrow('No base URL')
  })

  // A gateway can want its own value in the header that normally carries the
  // key. Chat sends the saved header then, so the refresh has to as well.
  it.each<[LLMProvider, string]>([
    ['openai', 'Authorization'],
    ['openai', 'authorization'],
    ['openai-compatible', 'Authorization'],
    ['openai-compatible', 'authorization'],
    ['openrouter', 'Authorization'],
    ['openrouter', 'authorization'],
    ['ollama', 'Authorization'],
    ['ollama', 'authorization'],
    ['lmstudio', 'Authorization'],
    ['lmstudio', 'authorization'],
    ['moonshot', 'Authorization'],
    ['moonshot', 'authorization'],
    ['anthropic', 'x-api-key'],
    ['anthropic', 'X-Api-Key'],
    ['anthropic', 'anthropic-version'],
    ['anthropic', 'Anthropic-Version'],
    ['google', 'x-goog-api-key'],
    ['google', 'X-Goog-Api-Key'],
  ])(
    'sends a saved header over its own, like chat: %s %s',
    async (type, name) => {
      const received: { path: string; value: string | null }[] = []
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(request) {
          received.push({
            path: new URL(request.url).pathname,
            value: request.headers.get(name),
          })
          return Response.json({ data: [], models: [] })
        },
      })
      try {
        const saved = {
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          apiKey: 'fake-key',
          headers: { [name]: 'custom-value' },
        }
        await fetchProviderModelIds({ ...saved, type })
        const { model } = await createLanguageModel({
          ...saved,
          provider: type,
          model: 'test-model',
          conversationId: 'conversation',
        })
        // Only the request matters here, not the empty answer.
        await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(
          () => {},
        )
      } finally {
        await server.stop(true)
      }
      expect(received).toHaveLength(2)
      expect(received[0]).toEqual({ path: '/v1/models', value: 'custom-value' })
      expect(received[1]?.value).toBe('custom-value')
    },
  )
})
