import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

// Keep the module's other exports: agent-server-url.hooks imports them too.
const realAgentServerUrlHelpers = await import(
  '@/modules/browser/agent-server-url.helpers'
)
mock.module('@/modules/browser/agent-server-url.helpers', () => ({
  ...realAgentServerUrlHelpers,
  resolveAgentServerUrl: mock(async () => 'http://127.0.0.1:9999'),
}))

const removeExecutionHistory = mock(async () => {})
mock.module('@/lib/execution-history/storage', () => ({
  removeConversationExecutionHistory: removeExecutionHistory,
}))
const announceDeleted = mock(async () => {})
mock.module('@/lib/conversations/deleted-conversation-storage', () => ({
  announceDeletedConversation: announceDeleted,
}))

const {
  fetchServerConversations,
  searchServerConversations,
  fetchServerConversation,
  deleteServerConversation,
} = await import('./conversations.hooks')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const originalFetch = globalThis.fetch

describe('server conversations api', () => {
  beforeEach(() => {
    removeExecutionHistory.mockClear()
    announceDeleted.mockClear()
    removeExecutionHistory.mockImplementation(async () => {})
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('lists conversations, defaulting a missing snippet to empty', async () => {
    const fetchMock = mock((_input: RequestInfo | URL) =>
      Promise.resolve(
        jsonResponse({
          conversations: [
            { id: 'a', lastMessagedAt: 2, lastUserMessage: 'hi' },
            { id: 'b', lastMessagedAt: 1 },
          ],
        }),
      ),
    )
    globalThis.fetch = fetchMock as never

    expect(await fetchServerConversations()).toEqual([
      { id: 'a', lastMessagedAt: 2, lastUserMessage: 'hi' },
      { id: 'b', lastMessagedAt: 1, lastUserMessage: '' },
    ])
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:9999/conversations',
    )
  })

  it('loads a conversation and returns null on 404', async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({
        conversation: {
          id: 'a',
          messages: [{ id: 'm', role: 'user', parts: [] }],
        },
      }),
    ) as never
    expect((await fetchServerConversation('a'))?.messages).toHaveLength(1)

    globalThis.fetch = mock(async () =>
      jsonResponse({ error: 'Unknown conversation' }, 404),
    ) as never
    expect(await fetchServerConversation('missing')).toBeNull()
  })

  it('deletes then clears execution history, tolerating a 404', async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({ success: true }),
    ) as never
    await deleteServerConversation('a')
    expect(removeExecutionHistory).toHaveBeenCalledWith('a')

    removeExecutionHistory.mockClear()
    globalThis.fetch = mock(async () =>
      jsonResponse({ error: 'Unknown conversation' }, 404),
    ) as never
    await deleteServerConversation('missing')
    expect(removeExecutionHistory).toHaveBeenCalledWith('missing')
  })

  it('announces a deletion even when clearing history fails', async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({ success: true }),
    ) as never
    removeExecutionHistory.mockImplementationOnce(async () => {
      throw new Error('quota')
    })
    await expect(deleteServerConversation('a')).rejects.toThrow('quota')
    expect(announceDeleted).toHaveBeenCalledWith('a')
  })

  it('searches conversations through the server for the sidebar list', async () => {
    const fetchMock = mock((_input: RequestInfo | URL) =>
      Promise.resolve(
        jsonResponse({
          conversations: [
            { id: 'a', lastMessagedAt: 2, lastUserMessage: 'thanks' },
          ],
        }),
      ),
    )
    globalThis.fetch = fetchMock as never

    expect(await searchServerConversations('lisbon hotels')).toEqual([
      { id: 'a', lastMessagedAt: 2, lastUserMessage: 'thanks' },
    ])
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://127.0.0.1:9999/conversations?q=lisbon+hotels',
    )
  })

  it('throws when the list request fails', async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({ error: 'boom' }, 500),
    ) as never
    await expect(fetchServerConversations()).rejects.toThrow(
      'Failed to load conversations (500)',
    )
  })
})
