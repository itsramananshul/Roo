import { describe, expect, it, mock } from 'bun:test'
import {
  conversationReconnectUrl,
  fetchConversationRunState,
  HandedOffSends,
  handOffRefusedSend,
  isRunAlreadyActiveError,
  mustFollowRun,
  requestConversationStop,
  runToFollow,
  steerOutcome,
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

  it('joins a run where the messages it already has end', () => {
    expect(
      conversationReconnectUrl('http://localhost:9000', 'chat', 'run', 6),
    ).toBe('http://localhost:9000/chat/chat/stream?runId=run&from=6')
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

  it('reports a stop the server did not confirm', async () => {
    const ok = mock(async () => new Response(null, { status: 200 }))
    expect(
      await requestConversationStop(
        'http://s',
        'c/1',
        ok as unknown as typeof fetch,
      ),
    ).toBe(true)
    expect(ok).toHaveBeenCalledWith('http://s/chat/c%2F1/stop', {
      method: 'POST',
    })
    const refused = mock(async () => new Response(null, { status: 503 }))
    expect(
      await requestConversationStop(
        'http://s',
        'c',
        refused as unknown as typeof fetch,
      ),
    ).toBe(false)
    const offline = mock(async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(
      await requestConversationStop(
        'http://s',
        'c',
        offline as unknown as typeof fetch,
      ),
    ).toBe(false)
  })

  it('resends a steer as a new turn only when the run already ended', () => {
    expect(steerOutcome(200)).toBe('queued')
    expect(steerOutcome(409)).toBe('new-turn')
    expect(steerOutcome(400)).toBe('failed')
    expect(steerOutcome(403)).toBe('failed')
    expect(steerOutcome(503)).toBe('failed')
  })

  it('recognises a send refused because the run is still going', () => {
    expect(
      isRunAlreadyActiveError(
        new Error('{"error":"An agent turn is already running"}'),
      ),
    ).toBe(true)
    expect(isRunAlreadyActiveError(new Error('Failed to fetch'))).toBe(false)
  })

  it('follows a follow-up run unless this view already follows it', () => {
    // A side panel showing a conversation from history has a panel
    // attachment but no routing for it: it must still follow the run.
    expect(mustFollowRun('running', false)).toBe(true)
    expect(mustFollowRun('running', true)).toBe(false)
    expect(mustFollowRun('completed', false)).toBe(false)
  })

  it('hands a refused send to the run only while one is live', async () => {
    const calls: string[] = []
    const deps = (live: boolean | Error, shown = true) => ({
      isRunLive: async () => {
        if (live instanceof Error) throw live
        return live
      },
      isStillShown: () => shown,
      steer: () => calls.push('steer'),
      follow: () => calls.push('follow'),
    })
    // An ACP session still winding down refuses while nothing runs: no
    // steer, or the steer's new turn is refused again, round and round.
    expect(await handOffRefusedSend(deps(false))).toBe(false)
    expect(await handOffRefusedSend(deps(new Error('offline')))).toBe(false)
    expect(await handOffRefusedSend(deps(true, false))).toBe(false)
    expect(calls).toEqual([])
    expect(await handOffRefusedSend(deps(true))).toBe(true)
    expect(calls).toEqual(['steer', 'follow'])
  })

  it('follows a run of the shown conversation only from an idle view', () => {
    const running = [
      { conversationId: 'other', runId: 'o1' },
      { conversationId: 'shown', runId: 'r1' },
    ]
    const view = {
      conversationId: 'shown',
      idle: true,
      restoring: false,
      followedRun: undefined,
    }
    expect(runToFollow(running, view)).toBe('r1')
    // Never another conversation's run.
    expect(runToFollow(running.slice(0, 1), view)).toBeUndefined()
    // Not while streaming or restoring: those show the run themselves.
    expect(runToFollow(running, { ...view, idle: false })).toBeUndefined()
    expect(runToFollow(running, { ...view, restoring: true })).toBeUndefined()
    // Not a run it follows already.
    expect(
      runToFollow(running, { ...view, followedRun: 'shown:r1' }),
    ).toBeUndefined()
  })

  it('never lets Retry send a message the live run already took', async () => {
    const sends = new HandedOffSends()
    expect(await sends.retryAction('c1', 'm1')).toBe('resend')
    // Refused with 409; Retry pressed while the handoff is still deciding
    // waits for it, then shows the run that took the message.
    let settle!: (handed: boolean) => void
    sends.track('c1', 'm1', new Promise((resolve) => (settle = resolve)))
    const early = sends.retryAction('c1', 'm1')
    settle(true)
    expect(await early).toBe('show-run')
    expect(await sends.retryAction('c1', 'm1')).toBe('show-run')
    // Other messages and conversations retry normally.
    expect(await sends.retryAction('c1', 'm2')).toBe('resend')
    expect(await sends.retryAction('c2', 'm1')).toBe('resend')
    expect(await sends.retryAction('c1', undefined)).toBe('resend')
  })

  it('lets Retry send a message no live run took', async () => {
    const sends = new HandedOffSends()
    sends.track('c1', 'm1', Promise.resolve(false))
    expect(await sends.retryAction('c1', 'm1')).toBe('resend')
    sends.track('c1', 'm2', Promise.reject(new Error('offline')))
    expect(await sends.retryAction('c1', 'm2')).toBe('resend')
  })
})
