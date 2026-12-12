import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { createElement, type FC } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'

let localRows: Array<{
  id: string
  lastMessagedAt: number
  lastUserMessage: string
  agentId?: string
  providerId?: string
  modelId?: string
}>
let queryState: { isPending?: boolean; isError?: boolean }
let runningIds: string[]
let chatTargets: Array<{
  kind: 'llm' | 'acp'
  id: string
  name: string
}>

mock.module('@/modules/conversations/conversations.hooks', () => ({
  useServerConversations: () => ({ data: localRows, ...queryState }),
  useDeleteServerConversation: () => ({ mutate: () => {} }),
}))
mock.module('@/modules/chat/conversation-runs.hooks', () => ({
  useRunningConversations: () => ({ data: runningIds }),
}))
mock.module('@/modules/chat/use-chat-target-selection', () => ({
  useChatTargetSelection: () => ({ chatTargets }),
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => ({ conversationId: 'active' }),
}))

const { ChatHistory } = (await import('./ChatHistory')) as { ChatHistory: FC }

beforeEach(() => {
  localRows = []
  queryState = {}
  runningIds = []
  chatTargets = []
})

// The real ConversationList links to each conversation, so it needs a router.
// The previous version of this test never hit that, because it mocked the list
// away and only checked which sections rendered.
function render() {
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(ChatHistory)),
  )
}

describe('ChatHistory', () => {
  it('lists the conversations stored on this machine', () => {
    localRows = [
      { id: 'a', lastMessagedAt: Date.now(), lastUserMessage: 'hello there' },
    ]

    expect(render()).toContain('hello there')
  })

  it('says so when this machine has none, rather than rendering nothing', () => {
    expect(render()).toContain('No conversations on this device yet')
  })

  // There is one source now. The account list, the heading that introduced it
  // and the deduplication between the two are all gone with sign-in.
  it('shows no account section', () => {
    localRows = [
      { id: 'a', lastMessagedAt: Date.now(), lastUserMessage: 'hello' },
    ]
    const html = render()

    expect(html).not.toContain('account')
    expect(html).not.toContain('Account')
  })

  it('keeps one scroll container', () => {
    expect((render().match(/<main/g) ?? []).length).toBe(1)
  })

  it('shows the target a conversation is pinned to and marks a running turn', () => {
    localRows = [
      {
        id: 'a',
        lastMessagedAt: Date.now(),
        lastUserMessage: 'hello',
        providerId: 'openai-1',
        modelId: 'gpt-5.5',
      },
    ]
    runningIds = ['a']
    chatTargets = [{ kind: 'llm', id: 'openai-1', name: 'OpenAI' }]

    const html = render()
    expect(html).toContain('OpenAI · gpt-5.5')
    expect(html).toContain('Running')
  })

  it('does not claim there is no history while it loads or when it fails', () => {
    queryState = { isPending: true }
    expect(render()).toContain('Loading conversations…')
    expect(render()).not.toContain('No conversations on this device yet')

    queryState = { isPending: false, isError: true }
    expect(render()).toContain('Couldn’t load history.')
    expect(render()).not.toContain('No conversations on this device yet')
  })

  it('names a conversation whose last message had no text', () => {
    localRows = [{ id: 'a', lastMessagedAt: Date.now(), lastUserMessage: '' }]

    expect(render()).toContain('Untitled conversation')
  })
})
