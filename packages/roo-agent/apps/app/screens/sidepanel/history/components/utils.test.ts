import { expect, test } from 'bun:test'
import { conversationPinnedLabel, groupConversations } from './utils'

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

test('puts yesterday under Yesterday across a week or month boundary', () => {
  const conversation = (lastMessagedAt: number) => ({
    id: String(lastMessagedAt),
    lastMessagedAt,
    lastUserMessage: 'hi',
  })
  const sunday = new Date(2026, 11, 27, 10, 0)
  const saturday = new Date(2026, 11, 26, 20, 0).getTime()
  expect(
    groupConversations([conversation(saturday)], sunday).yesterday.map(
      (item) => item.lastMessagedAt,
    ),
  ).toEqual([saturday])

  const monthStart = new Date(2026, 10, 1, 10, 0)
  const lastMonthEnd = new Date(2026, 9, 31, 20, 0).getTime()
  expect(
    groupConversations([conversation(lastMonthEnd)], monthStart).yesterday.map(
      (item) => item.lastMessagedAt,
    ),
  ).toEqual([lastMonthEnd])

  const today = new Date(2026, 11, 27, 9, 0).getTime()
  const earlier = new Date(2026, 11, 25, 9, 0).getTime()
  const grouped = groupConversations(
    [conversation(today), conversation(earlier)],
    sunday,
  )
  expect(grouped.today.map((item) => item.lastMessagedAt)).toEqual([today])
  expect(grouped.earlier.map((item) => item.lastMessagedAt)).toEqual([earlier])
})
