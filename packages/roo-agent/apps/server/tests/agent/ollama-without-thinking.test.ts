import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import type { ResolvedAgentConfig } from '../../src/agent/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Chats twice with a stand-in for Ollama; returns the efforts it was sent. */
async function chatTwice(refusal: string | undefined) {
  const efforts: unknown[] = []
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    efforts.push(body.reasoning_effort)
    if (refusal && body.reasoning_effort) {
      return Response.json({ error: { message: refusal } }, { status: 400 })
    }
    return new Response(
      'data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"llama3.2","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  }) as typeof fetch
  const config: ResolvedAgentConfig = {
    conversationId: 'conversation-1',
    provider: 'ollama',
    model: 'llama3.2',
    baseUrl: 'http://127.0.0.1:1234/v1',
    reasoningEffort: 'high',
    supportsReasoning: true,
  }
  const { model } = await createLanguageModel(config)
  const agent = new ToolLoopAgent({
    model,
    ...buildAgentReasoningConfig(config),
  })
  const texts: string[] = []
  const errors: unknown[] = []
  for (let turn = 0; turn < 2; turn++) {
    const result = await agent.stream({ prompt: 'hello' })
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') texts.push(part.text)
      if (part.type === 'error') errors.push(part.error)
    }
  }
  return { efforts, texts, errors }
}

describe('Ollama models and a saved reasoning effort', () => {
  it('answers without it when the model cannot think', async () => {
    expect(await chatTwice('"llama3.2" does not support thinking')).toEqual({
      efforts: ['high', undefined, undefined],
      texts: ['ok', 'ok'],
      errors: [],
    })
  })

  it('keeps it for a model that thinks', async () => {
    expect((await chatTwice(undefined)).efforts).toEqual(['high', 'high'])
  })

  it('passes any other refusal on', async () => {
    const { efforts, texts, errors } = await chatTwice('model not found')
    expect(efforts).toEqual(['high', 'high'])
    expect(texts).toEqual([])
    expect(errors).toHaveLength(2)
  })
})
