import { expect, test } from 'bun:test'
import { conversationPinnedLabel } from './utils'

const targets = [
  { kind: 'llm', id: 'openai-1', name: 'OpenAI' },
  { kind: 'acp', id: 'claude-1', name: 'Claude Code' },
] as never

test('labels a legacy agent row with its agent, not the old browser provider', () => {
  expect(
    conversationPinnedLabel(
      {
        agentId: 'claude-1',
        providerId: 'openai-1',
        modelId: 'gpt-5.5',
      },
      targets,
    ),
  ).toBe('Claude Code')
})

test('does not fall back to the browser provider when the agent is missing', () => {
  expect(
    conversationPinnedLabel(
      {
        agentId: 'removed-agent',
        providerId: 'openai-1',
        modelId: 'gpt-5.5',
      },
      targets,
    ),
  ).toBeUndefined()
})

test('keeps model labels for normal agent and browser rows', () => {
  expect(
    conversationPinnedLabel(
      { agentId: 'claude-1', modelId: 'claude-opus-4-1' },
      targets,
    ),
  ).toBe('Claude Code · claude-opus-4-1')
  expect(
    conversationPinnedLabel(
      { providerId: 'openai-1', modelId: 'gpt-5.5' },
      targets,
    ),
  ).toBe('OpenAI · gpt-5.5')
})
