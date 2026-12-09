import { describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

// The models endpoint spawns the agent's CLI on a cache miss, so mounting the
// selector must not fetch. Records every `enabled` the selector asks for.
const enabledCalls: boolean[] = []
let cachedModels: Array<{ id: string; name?: string }> | undefined

mock.module('@/modules/agents/agents.hooks', () => ({
  useAcpAgentModels: (_agentId: string | undefined, enabled = true) => {
    enabledCalls.push(enabled)
    return {
      data: cachedModels ? { models: cachedModels } : undefined,
      isLoading: false,
      error: null,
    }
  },
}))

const { ChatModelSelector } = await import('./ChatModelSelector')

describe('ChatModelSelector', () => {
  it('does not fetch models on mount, even with a model or saved default set', () => {
    enabledCalls.length = 0
    cachedModels = undefined

    const markup = renderToStaticMarkup(
      <ChatModelSelector
        agentId="agent-1"
        modelId="explabs/deepseek"
        defaultLabel="opencode/big-pickle"
        onModelChange={() => {}}
      />,
    )

    expect(enabledCalls.length).toBeGreaterThan(0)
    expect(enabledCalls.every((enabled) => enabled === false)).toBe(true)
    expect(markup).toContain('explabs/deepseek')
  })

  it('names the model from an already cached list without fetching', () => {
    enabledCalls.length = 0
    cachedModels = [{ id: 'explabs/deepseek', name: 'DeepSeek Flash' }]

    const markup = renderToStaticMarkup(
      <ChatModelSelector
        agentId="agent-1"
        modelId="explabs/deepseek"
        onModelChange={() => {}}
      />,
    )

    expect(markup).toContain('DeepSeek Flash')
    expect(enabledCalls.every((enabled) => enabled === false)).toBe(true)
  })
})
