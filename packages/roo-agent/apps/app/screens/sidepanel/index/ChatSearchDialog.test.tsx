import { afterEach, expect, it, mock } from 'bun:test'
import { handlersOf, removeDialog, showDialog } from '@/lib/testing/dialog-dom'

const empty = { conversations: [], memory: [], pages: [] }
mock.module('@/modules/chat/conversation-search.hooks', () => ({
  useConversationSearch: (query: string) => {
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
  },
}))
mock.module('@/modules/chat/chat-session-context', () => ({
  useChatSessionContext: () => ({
    conversationId: 'conv',
    messages: [],
    openConversation: () => {},
  }),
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
  const input = await openSearch()
  await type(input, 'xq')
  expect(document.body.textContent).toContain('Nothing matches')

  await type(input, 'yes')
  expect(document.body.textContent).not.toContain('Nothing matches')
  expect(document.body.textContent).not.toContain('yes')
})
