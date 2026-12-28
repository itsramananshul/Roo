import { afterEach, describe, expect, it } from 'bun:test'
import { generateText } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { createLLMProvider } from '../../src/lib/clients/llm/provider'
import { fetchProviderModelIds } from '../../src/lib/providers/provider-models'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

async function requestUrl(run: () => Promise<unknown>): Promise<string> {
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input))
    return Response.json({ error: { message: 'stop' } }, { status: 401 })
  }) as typeof fetch
  await run().catch(() => {})
  expect(urls).toHaveLength(1)
  return urls[0] ?? ''
}

const config = {
  provider: 'anthropic' as const,
  model: 'claude-sonnet-4-6',
  apiKey: 'fake-key',
  baseUrl: 'https://gw.test',
}

describe('Anthropic base URL without a version path', () => {
  it.each([
    'https://gw.test',
    'https://api.minimax.io/anthropic',
    'https://api.moonshot.ai/anthropic',
  ])('adds /v1 for %s in chat and provider test', async (baseUrl) => {
    const chatUrl = await requestUrl(async () => {
      const { model } = await createLanguageModel({
        ...config,
        baseUrl,
        conversationId: 'c1',
      })
      await generateText({ model, prompt: 'hi', maxRetries: 0 })
    })
    expect(chatUrl).toBe(`${baseUrl}/v1/messages`)

    const testUrl = await requestUrl(async () => {
      await generateText({
        model: createLLMProvider({ ...config, baseUrl }),
        prompt: 'hi',
        maxRetries: 0,
      })
    })
    expect(testUrl).toBe(`${baseUrl}/v1/messages`)
  })

  it('keeps an address that already names /v1', async () => {
    const baseUrl = 'https://api.minimax.io/anthropic/v1'
    const url = await requestUrl(async () => {
      const { model } = await createLanguageModel({
        ...config,
        baseUrl,
        conversationId: 'c1',
      })
      await generateText({ model, prompt: 'hi', maxRetries: 0 })
    })
    expect(url).toBe(`${baseUrl}/messages`)
  })

  it('lists Anthropic models under /v1 too', async () => {
    const calls: string[] = []
    await fetchProviderModelIds(
      {
        type: 'anthropic',
        baseUrl: 'https://api.minimax.io/anthropic',
        apiKey: 'fake-key',
        headers: null,
      },
      async (url) => {
        calls.push(url)
        return Response.json({ data: [] })
      },
    )
    expect(calls).toEqual([
      'https://api.minimax.io/anthropic/v1/models?limit=1000',
    ])

    calls.length = 0
    await fetchProviderModelIds(
      {
        type: 'anthropic',
        baseUrl: 'https://api.minimax.io/anthropic/v1',
        apiKey: 'fake-key',
        headers: null,
      },
      async (url) => {
        calls.push(url)
        return Response.json({ data: [] })
      },
    )
    expect(calls).toEqual([
      'https://api.minimax.io/anthropic/v1/models?limit=1000',
    ])
  })
})
