import { afterEach, expect, it, mock } from 'bun:test'
import { handlersOf, removeDialog, showDialog } from '@/lib/testing/dialog-dom'

const empty = { conversations: [], memory: [], pages: [] }
type SearchState = {
  data: unknown
  isFetching: boolean
  isError: boolean
  isPlaceholderData: boolean
}
let searchResponse: (query: string) => SearchState = () => ({
  data: undefined,
  isFetching: false,
  isError: false,
  isPlaceholderData: false,
})
let session = {
  conversationId: 'conv',
  messages: [] as Array<{
    id: string
    role: string
    parts: Array<{ type: string; text: string }>
  }>,
  openConversation: (..._args: unknown[]) => {},
}

mock.module('@/modules/chat/conversation-search.hooks', () => ({
  useConversationSearch: (query: string) => searchResponse(query),
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => session,
}))

const { act, createElement } = await import('react')
const { ChatSearchButton } = await import('./ChatSearchDialog')

afterEach(async () => {
  await removeDialog()
})

async function openSearch() {
  await showDialog(createElement(ChatSearchButton))
  const trigger = document.querySelector(
    'button[title="Search conversations and memory"]',
  )
  await act(async () => {
    handlersOf(trigger).onClick({})
    await new Promise((done) => setTimeout(done, 0))
  })
  return document.querySelector('input[aria-label="Search query"]')
}

async function type(input: Element | null, value: string) {
  await act(async () => {
    handlersOf(input).onChange({ target: { value } })
  })
  await act(async () => {
    await new Promise((done) => setTimeout(done, 300))
  })
}

it('does not say nothing matches while a new search is still loading', async () => {
  searchResponse = (query) => {
    if (query === 'xq') {
      return {
        data: empty,
        isFetching: false,
        isError: false,
        isPlaceholderData: false,
      }
    }
    if (query === 'yes') {
      return {
        data: empty,
        isFetching: true,
        isError: false,
        isPlaceholderData: true,
      }
    }
    return {
      data: undefined,
      isFetching: false,
      isError: false,
      isPlaceholderData: false,
    }
  }
  const input = await openSearch()
  await type(input, 'xq')
  expect(document.body.textContent).toContain('Nothing matches')

  await type(input, 'yes')
  expect(document.body.textContent).not.toContain('Nothing matches')
  expect(document.body.textContent).not.toContain('yes')
})

it('picks the message with the hit role and full text in an open chat', async () => {
  const opened: unknown[] = []
  session = {
    conversationId: 'conv',
    messages: [
      { id: 'c1', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      {
        id: 'c2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Say yes to go on.' }],
      },
      { id: 'c3', role: 'user', parts: [{ type: 'text', text: 'yes' }] },
    ],
    openConversation: (...args: unknown[]) => {
      opened.push(args)
    },
  }
  const hit = {
    conversations: [
      {
        conversationId: 'conv',
        messageId: 'server-3',
        role: 'user',
        snippet: 'yes',
        highlights: [[0, 3]] as Array<[number, number]>,
        score: 1,
        updatedAt: 1,
        lastMessagedAt: 1,
        title: 'hello',
      },
    ],
    memory: [],
    pages: [],
  }
  searchResponse = (query) => ({
    data: query === 'yes' ? hit : undefined,
    isFetching: false,
    isError: false,
    isPlaceholderData: false,
  })

  const input = await openSearch()
  await type(input, 'yes')
  const result = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('hello'),
  )
  await act(async () => {
    handlersOf(result).onClick({})
    await new Promise((done) => setTimeout(done, 0))
  })
  expect(opened).toEqual([['conv', { focusMessageId: 'c3' }]])
})
