import { afterEach, describe, expect, it } from 'bun:test'
import { ToolLoopAgent } from 'ai'
import { createLanguageModel } from '../../src/agent/provider-factory'
import { buildAgentReasoningConfig } from '../../src/agent/reasoning-config'
import type { ResolvedAgentConfig } from '../../src/agent/types'

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** The model settings Bedrock is sent for one chat turn. */
async function sentFields(model: string, reasoningEffort: string) {
  const fields: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    fields.push(
      JSON.parse(String(init?.body)).additionalModelRequestFields ?? {},
    )
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  const config: ResolvedAgentConfig = {
    conversationId: 'conversation-1',
    provider: 'bedrock',
    model,
    region: 'us-east-1',
    accessKeyId: 'AKIAFAKE',
    secretAccessKey: 'fake-secret',
    reasoningEffort,
    supportsReasoning: true,
  }
  const agent = new ToolLoopAgent({
    model: (await createLanguageModel(config)).model,
    maxRetries: 0,
    ...buildAgentReasoningConfig(config),
  })
  const result = await agent.stream({ prompt: 'hello' })
  await result.consumeStream({ onError: () => {} })
  expect(fields).toHaveLength(1)
  return fields[0]
}

describe('Claude thinking on Amazon Bedrock', () => {
  it.each([
    'us.anthropic.claude-opus-4-7',
    'us.anthropic.claude-opus-5-5',
    'global.anthropic.claude-sonnet-5',
    'us.anthropic.claude-fable-5-1',
  ])('sends no token budget to %s, which refuses one', async (model) => {
    expect(await sentFields(model, 'high')).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
  })

  it('still sends a budget to a model without adaptive thinking', async () => {
    const { thinking } = await sentFields(
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'medium',
    )
    expect(thinking).toEqual({
      type: 'enabled',
      budget_tokens: expect.any(Number),
    })
  })
})
