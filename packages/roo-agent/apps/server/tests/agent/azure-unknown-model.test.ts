import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import { ChatRequestSchema } from '../../src/api/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** The reasoning setting Azure is sent for a chat request from the app. */
async function sentReasoning(model: string, supportsReasoning?: boolean) {
  const request = ChatRequestSchema.parse({
    conversationId: '6ff46e3b-e45a-40a4-9157-ca520e800f43',
    message: 'hello',
    target: { type: 'browseros', providerId: 'azure-1' },
    supportsReasoning,
  })
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  const config = {
    conversationId: request.conversationId,
    provider: 'azure' as const,
    model,
    apiKey: 'local-test-key',
    resourceName: 'test',
    reasoningEffort: 'high',
    supportsReasoning: request.supportsReasoning,
  }
  const agent = new ToolLoopAgent({
    model: (await createLanguageModel(config)).model,
    maxRetries: 0,
    ...buildAgentReasoningConfig(config),
  })
  const result = await agent.stream({ prompt: 'hello' })
  await result.consumeStream({ onError: () => {} })
  expect(bodies).toHaveLength(1)
  return bodies[0].reasoning
}

describe('reasoning for Azure deployments', () => {
  it.each(['gpt-4o', 'gpt-4.1', 'my-deployment'])(
    'is not sent when nobody said %s can reason',
    async (model) => {
      expect(await sentReasoning(model)).toBeUndefined()
    },
  )

  it('is sent to a model known to reason', async () => {
    const reasoning = { effort: 'high', summary: 'auto' }
    expect(await sentReasoning('gpt-5')).toEqual(reasoning)
    expect(await sentReasoning('my-deployment', true)).toEqual(reasoning)
  })
})
