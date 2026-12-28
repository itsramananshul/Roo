import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import type { ResolvedAgentConfig } from '../../src/agent/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Runs one turn the way the agent does and returns the body it sent. */
async function sentBody(
  overrides: Partial<ResolvedAgentConfig>,
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({ error: { message: 'stop' } }, { status: 404 })
  }) as typeof fetch
  const config: ResolvedAgentConfig = {
    conversationId: 'conversation-1',
    provider: 'openai-compatible',
    model: 'gpt-5.5',
    apiKey: 'local-test-key',
    baseUrl: 'http://127.0.0.1:1234/v1',
    reasoningEffort: 'high',
    ...overrides,
  }
  const { model } = await createLanguageModel(config)
  const agent = new ToolLoopAgent({
    model,
    maxRetries: 0,
    ...buildAgentReasoningConfig(config),
    onError: () => {},
  } as ConstructorParameters<typeof ToolLoopAgent>[0])
  const result = await agent.stream({ prompt: 'hello' })
  await result.consumeStream({ onError: () => {} })
  expect(bodies).toHaveLength(1)
  return bodies[0] ?? {}
}

describe('OpenAI-compatible reasoning effort', () => {
  it.each(['gpt-5.5', 'claude-opus-5-5', 'qwen3.8-flash'])(
    'sends the chosen effort for %s',
    async (model) => {
      expect((await sentBody({ model })).reasoning_effort).toBe('high')
    },
  )

  it('leaves the default to the server when no effort is set', async () => {
    const body = await sentBody({ reasoningEffort: undefined })
    expect(body.reasoning_effort).toBeUndefined()
  })
})

describe('OpenAI provider with a prefixed model name', () => {
  it.each(['openai/gpt-5.5', 'litellm/gpt-5.5', 'gpt-5.5'])(
    'sends the reasoning setting for %s',
    async (model) => {
      const body = await sentBody({ provider: 'openai', model })
      expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    },
  )

  it('does not force reasoning for a prefixed non-reasoning model', async () => {
    const body = await sentBody({ provider: 'openai', model: 'openai/gpt-4o' })
    expect(body.reasoning).toBeUndefined()
  })
})
