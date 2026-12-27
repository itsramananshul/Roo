import { describe, expect, it } from 'bun:test'
import type { SidepanelChatTarget } from '@/modules/chat/sidepanel-chat-targets'
import { conversationPinnedLabel } from './utils'

const targets = [
  { kind: 'llm', id: 'openai-1', name: 'OpenAI' },
  { kind: 'acp', id: 'claude-1', name: 'Claude Code' },
] as SidepanelChatTarget[]

describe('conversationPinnedLabel', () => {
  it('names the coding agent, not an old provider left on the row', () => {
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

  it('shows a model pinned to the coding agent itself', () => {
    expect(
      conversationPinnedLabel(
        { agentId: 'claude-1', modelId: 'claude-opus' },
        targets,
      ),
    ).toBe('Claude Code · claude-opus')
  })

  it('shows a model provider and its model', () => {
    expect(
      conversationPinnedLabel(
        { providerId: 'openai-1', modelId: 'gpt-5.5' },
        targets,
      ),
    ).toBe('OpenAI · gpt-5.5')
  })
})
