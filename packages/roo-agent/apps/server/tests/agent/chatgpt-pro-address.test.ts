import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type LanguageModel, streamText } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { createLLMProvider } from '../../src/lib/clients/llm/provider'

const CODEX_URL = 'https://chatgpt.com/backend-api/codex/responses'

const originalFetch = globalThis.fetch
const originalBaseUrl = process.env.OPENAI_BASE_URL
let requests: { url: string; headers: Headers }[] = []

beforeEach(() => {
  requests = []
  globalThis.fetch = (async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers) })
    return new Response('{}', { status: 404 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  setBaseUrl(originalBaseUrl)
})

function setBaseUrl(value: string | undefined) {
  if (value === undefined) delete process.env.OPENAI_BASE_URL
  else process.env.OPENAI_BASE_URL = value
}

async function send(model: LanguageModel) {
  await streamText({
    model,
    prompt: 'hello',
    maxRetries: 0,
    onError: () => {},
  }).consumeStream()
}

const config = {
  provider: 'chatgpt-pro' as const,
  model: 'test-model',
  apiKey: 'fake-chatgpt-token',
  accountId: 'fake-account',
}

function expectOnlyChatGPT() {
  expect(requests.map((request) => request.url)).toEqual([CODEX_URL])
  expect(requests[0].headers.get('authorization')).toBe(
    'Bearer fake-chatgpt-token',
  )
  expect(requests[0].headers.get('chatgpt-account-id')).toBe('fake-account')
}

// The OpenAI SDK reads OPENAI_BASE_URL when no address is passed. The ChatGPT
// sign-in token must never follow it to another server.
describe('ChatGPT sign-in address', () => {
  for (const baseUrl of [
    undefined,
    'http://127.0.0.1:4000',
    'http://127.0.0.1:4000/v1',
  ]) {
    const label = baseUrl ?? 'nothing'

    it(`sends chat only to ChatGPT with OPENAI_BASE_URL set to ${label}`, async () => {
      setBaseUrl(baseUrl)
      const { model } = await createLanguageModel({
        ...config,
        conversationId: 'c1',
      })
      await send(model)
      expectOnlyChatGPT()
    })

    it(`sends provider tests only to ChatGPT with OPENAI_BASE_URL set to ${label}`, async () => {
      setBaseUrl(baseUrl)
      await send(createLLMProvider(config))
      expectOnlyChatGPT()
    })
  }
})
