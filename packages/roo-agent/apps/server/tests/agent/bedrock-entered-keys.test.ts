import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { type LanguageModel, streamText } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { createLLMProvider } from '../../src/lib/clients/llm/provider'

const originalFetch = globalThis.fetch
const originalToken = process.env.AWS_BEARER_TOKEN_BEDROCK
let requests: Headers[] = []

beforeEach(() => {
  requests = []
  globalThis.fetch = (async (_url, init) => {
    requests.push(new Headers(init?.headers))
    return new Response('{}', { status: 404 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  setToken(originalToken)
})

function setToken(value: string | undefined) {
  if (value === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK
  else process.env.AWS_BEARER_TOKEN_BEDROCK = value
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
  provider: 'bedrock' as const,
  model: 'test-model',
  region: 'us-east-1',
  accessKeyId: 'AKIAFAKE',
  secretAccessKey: 'fake-secret',
  sessionToken: 'fake-session',
}

function expectSignedWithEnteredKeys() {
  expect(requests).toHaveLength(1)
  expect(requests[0].get('authorization')).toStartWith(
    'AWS4-HMAC-SHA256 Credential=AKIAFAKE/',
  )
  expect(requests[0].get('x-amz-security-token')).toBe('fake-session')
}

// The Bedrock SDK prefers AWS_BEARER_TOKEN_BEDROCK over the access keys it is
// given. A token set for another tool must not replace the keys entered in Roo.
describe('Bedrock access keys', () => {
  for (const token of [undefined, 'env-token']) {
    const label = token ? 'set' : 'not set'

    it(`signs chat with the entered keys when AWS_BEARER_TOKEN_BEDROCK is ${label}`, async () => {
      setToken(token)
      const { model } = await createLanguageModel({
        ...config,
        conversationId: 'c1',
      })
      await send(model)
      expectSignedWithEnteredKeys()
    })

    it(`signs provider tests with the entered keys when AWS_BEARER_TOKEN_BEDROCK is ${label}`, async () => {
      setToken(token)
      await send(createLLMProvider(config))
      expectSignedWithEnteredKeys()
    })
  }
})
