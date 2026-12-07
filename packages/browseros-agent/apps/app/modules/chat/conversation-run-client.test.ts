import { describe, expect, it, mock } from 'bun:test'
import {
  conversationReconnectUrl,
  fetchConversationRunState,
  fetchRunningConversationIds,
} from './conversation-run-client'

describe('conversation run client', () => {
  it('loads the server-owned base messages for a panel', async () => {
    const fetchImpl = mock(async () =>
      Response.json({
        conversationId: 'conversation/one',
        runId: 'run-1',
        status: 'running',
        messages: [{ id: 'user-1', role: 'user', parts: [] }],
      }),
    )

    const state = await fetchConversationRunState(
      'http://127.0.0.1:9000',
      'conversation/one',
      fetchImpl as unknown as typeof fetch,
    )

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:9000/chat/conversation%2Fone/state',
      { cache: 'no-store' },
    )
    expect(state.status).toBe('running')
    expect(state.messages[0]?.id).toBe('user-1')
  })

  it('builds the AI SDK reconnect endpoint from the conversation id', () => {
    expect(
      conversationReconnectUrl('http://127.0.0.1:9000', 'conversation/one'),
    ).toBe('http://127.0.0.1:9000/chat/conversation%2Fone/stream')
  })

  it('pins reconnects to the hydrated run instead of whichever turn is newest', () => {
    expect(
      conversationReconnectUrl('http://localhost:9000', 'chat', 'run/new'),
    ).toBe('http://localhost:9000/chat/chat/stream?runId=run%2Fnew')
  })

  it('rejects malformed state instead of poisoning React chat state', async () => {
    await expect(
      fetchConversationRunState(
        'http://127.0.0.1:9000',
        'conversation',
        (async () =>
          Response.json({ status: 'running' })) as unknown as typeof fetch,
      ),
    ).rejects.toThrow('Invalid active conversation state')
  })

  it('loads the ids of conversations with a turn in flight', async () => {
    const fetchImpl = mock(async () =>
      Response.json({ conversationIds: ['a', 'b'] }),
    )

    expect(
      await fetchRunningConversationIds(
        'http://127.0.0.1:9000',
        fetchImpl as unknown as typeof fetch,
      ),
    ).toEqual(['a', 'b'])
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:9000/chat/runs', {
      cache: 'no-store',
    })
  })

  it('rejects a malformed running list', async () => {
    await expect(
      fetchRunningConversationIds('http://127.0.0.1:9000', (async () =>
        Response.json({ conversationIds: [1] })) as unknown as typeof fetch),
    ).rejects.toThrow('Invalid running conversations')
  })
})
