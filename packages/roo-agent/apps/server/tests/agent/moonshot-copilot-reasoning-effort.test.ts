import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import type { ResolvedAgentConfig } from '../../src/agent/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Runs one chat turn the way the agent does and returns the body it sent. */
async function sentBody(
  overrides: Partial<ResolvedAgentConfig>,
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(
      'data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  }) as typeof fetch
  const config: ResolvedAgentConfig = {
    conversationId: 'conversation-1',
    provider: 'moonshot',
    model: 'kimi-k3',
    apiKey: 'local-test-key',
    baseUrl: 'http://127.0.0.1:1234/v1',
    ...overrides,
  }
  const { model } = await createLanguageModel(config)
  const agent = new ToolLoopAgent({
    model,
    ...buildAgentReasoningConfig(config),
  })
  const result = await agent.stream({ prompt: 'hello' })
  expect(await result.text).toBe('ok')
  expect(bodies).toHaveLength(1)
  return bodies[0]
}

describe('Moonshot reasoning effort', () => {
  it.each(['low', 'high', 'max'])(
    'sends the chosen effort: %s',
    async (reasoningEffort) => {
      const body = await sentBody({ reasoningEffort })
      expect(body.reasoning_effort).toBe(reasoningEffort)
    },
  )

  it('sends no effort for a model that does not reason', async () => {
    const body = await sentBody({
      reasoningEffort: 'high',
      supportsReasoning: false,
    })
    expect(body.reasoning_effort).toBeUndefined()
  })
})

describe('GitHub Copilot reasoning effort', () => {
  it.each(['none', 'low', 'xhigh'])(
    'sends the chosen effort: %s',
    async (reasoningEffort) => {
      const body = await sentBody({
        provider: 'github-copilot',
        model: 'gpt-5.5',
        baseUrl: undefined,
        reasoningEffort,
      })
      expect(body.reasoning_effort).toBe(reasoningEffort)
    },
  )

  it('sends no effort for a model that does not reason', async () => {
    const body = await sentBody({
      provider: 'github-copilot',
      model: 'gpt-5.5',
      baseUrl: undefined,
      reasoningEffort: 'high',
      supportsReasoning: false,
    })
    expect(body.reasoning_effort).toBeUndefined()
  })
})
