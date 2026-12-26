import { afterEach, describe, expect, it } from 'bun:test'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { createLanguageModel } from '../../src/agent/provider-factory'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const providers = [
  LLM_PROVIDERS.ANTHROPIC,
  LLM_PROVIDERS.OPENAI,
  LLM_PROVIDERS.GOOGLE,
  LLM_PROVIDERS.OPENROUTER,
  LLM_PROVIDERS.AZURE,
  LLM_PROVIDERS.LMSTUDIO,
  LLM_PROVIDERS.OLLAMA,
  LLM_PROVIDERS.BEDROCK,
  LLM_PROVIDERS.OPENAI_COMPATIBLE,
  LLM_PROVIDERS.MOONSHOT,
  LLM_PROVIDERS.CHATGPT_PRO,
  LLM_PROVIDERS.GITHUB_COPILOT,
  LLM_PROVIDERS.QWEN_CODE,
]

describe('model request timeout', () => {
  // Bun drops a silent request after a few minutes unless told not to, before
  // a slow local model has said its first word.
  it.each(providers)(
    'leaves it to the stream watchdog: %s',
    async (provider) => {
      const timeouts: unknown[] = []
      globalThis.fetch = (async (_url, init) => {
        timeouts.push((init as { timeout?: unknown }).timeout)
        return new Response('', {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }) as typeof fetch
      const { model } = await createLanguageModel({
        conversationId: 'conversation-1',
        provider,
        model: 'm',
        apiKey: 'local-test-key',
        ...(provider === LLM_PROVIDERS.BEDROCK
          ? { region: 'us-east-1', accessKeyId: 'id', secretAccessKey: 'key' }
          : { baseUrl: 'http://127.0.0.1:1234/v1' }),
      })
      const { stream } = await (model as LanguageModelV4).doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })
      await stream.cancel()
      expect(timeouts).toEqual([false])
    },
  )
})
