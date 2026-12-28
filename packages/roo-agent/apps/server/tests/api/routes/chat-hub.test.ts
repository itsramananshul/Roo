import { describe, expect, it, spyOn } from 'bun:test'
import type { UIMessage, UIMessageChunk } from 'ai'
import { createChatRoutes } from '../../../src/api/routes/chat'
import { ChatService } from '../../../src/api/services/chat-service'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'

const localServer = {
  server: {
    requestIP: () => ({ address: '127.0.0.1' }),
  },
} as never

describe('/chat server-owned run routes', () => {
  it('serves canonical state and a reconnect stream from the same hub', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    let source!: ReadableStreamDefaultController<UIMessageChunk>
    await runs.start({
      conversationId,
      messages: [{ id: 'user-1', role: 'user', parts: [] }],
      createStream: () =>
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            source = controller
          },
        }),
    })
    const app = route(runs)

    const stateResponse = await app.request(`/${conversationId}/state`)
    expect(stateResponse.status).toBe(200)
    expect(await stateResponse.json()).toMatchObject({
      conversationId,
      status: 'running',
      messages: [{ id: 'user-1' }],
    })

    const streamResponse = await app.request(`/${conversationId}/stream`)
    expect(streamResponse.headers.get('content-type')).toContain(
      'text/event-stream',
    )
    const text = streamResponse.text()
    source.enqueue({ type: 'text-start', id: 'answer-1' })
    source.close()
    expect(await text).toContain('"type":"text-start"')
  })

  it('returns a run snapshot that started while recovery was checked', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    const snapshot = {
      conversationId,
      runId: 'r1',
      status: 'running',
      messages: [],
      chunkCount: 0,
    }
    let reads = 0
    const getSnapshot = spyOn(
      ChatService.prototype,
      'getRunSnapshot',
    ).mockImplementation(async () => {
      reads++
      return (reads === 1 ? undefined : snapshot) as never
    })
    const awaiting = spyOn(
      ChatService.prototype,
      'isAwaitingResume',
    ).mockImplementation(async () => false)
    try {
      const app = route(runs)
      const response = await app.request(`/${conversationId}/state`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        runId: 'r1',
        status: 'running',
      })
    } finally {
      getSnapshot.mockRestore()
      awaiting.mockRestore()
    }
  })

  it('rejects a stream request for a superseded run and removes closed-tab bindings', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      panelTabIds: [42],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })
    const app = route(runs)
    const response = await app.request(`/${conversationId}/stream?runId=old`)
    expect(response.status).toBe(409)
    const removed = await app.request(
      'http://localhost/panels/42',
      {
        method: 'DELETE',
        headers: { Host: 'localhost', Origin: 'chrome-extension://assistant' },
      },
      localServer,
    )
    expect(removed.status).toBe(200)
    const assignments = runs.subscribePanelAssignments().getReader()
    expect((await assignments.read()).value?.assignments).toEqual([])
    await assignments.cancel()
    await runs.stop(conversationId)
  })

  it('hands on which chats a closed tab showed and which are still open', async () => {
    const removePanelTab = spyOn(ChatService.prototype, 'removePanelTab')
    try {
      const app = route(new ConversationRuns())
      const close = (body?: string) =>
        app.request(
          'http://localhost/panels/42',
          {
            method: 'DELETE',
            headers: {
              Host: 'localhost',
              Origin: 'chrome-extension://assistant',
            },
            body,
          },
          localServer,
        )
      const chats = { closed: ['a'], shown: ['b'] }
      expect((await close(JSON.stringify(chats))).status).toBe(200)
      expect(removePanelTab).toHaveBeenLastCalledWith(42, chats)
      expect((await close('nonsense')).status).toBe(200)
      expect(removePanelTab).toHaveBeenLastCalledWith(42, undefined)
    } finally {
      removePanelTab.mockRestore()
    }
  })

  it('keeps a run working in a tab whose panel moved to another conversation', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      panelTabIds: [42],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })
    runs.activeRun(conversationId)?.markWorkingTabs([42])
    const app = route(runs)
    const released = await app.request(
      'http://localhost/panels/42?scope=panel',
      {
        method: 'DELETE',
        headers: { Host: 'localhost', Origin: 'chrome-extension://assistant' },
      },
      localServer,
    )
    expect(released.status).toBe(200)
    const assignments = runs.subscribePanelAssignments().getReader()
    const state = (await assignments.read()).value
    expect(state?.assignments).toEqual([])
    expect(state?.workingTabs?.map((tab) => tab.tabId)).toEqual([42])
    await assignments.cancel()
    expect(runs.activeRun(conversationId)?.markWorkingTabs([43])).toBe(true)
    await runs.stop(conversationId)
  })

  it('replays a run that finishes between state hydration and reconnect', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    let source!: ReadableStreamDefaultController<UIMessageChunk>
    await runs.start({
      conversationId,
      messages: [{ id: 'user-1', role: 'user', parts: [] }],
      createStream: () =>
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            source = controller
          },
        }),
    })
    source.enqueue({ type: 'text-start', id: 'answer-1' })
    source.close()
    await eventually(() =>
      expect(runs.getSnapshot(conversationId)?.status).toBe('completed'),
    )

    const response = await route(runs).request(`/${conversationId}/stream`)

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('"type":"text-start"')
  })

  it('replays only the turn in flight to a view that has the earlier ones', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    let source!: ReadableStreamDefaultController<UIMessageChunk>
    let update!: (messages: UIMessage[], opensTurn?: boolean) => boolean
    await runs.start({
      conversationId,
      messages: [],
      createStream: (_signal, _runId, updateMessages) => {
        update = updateMessages
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            source = controller
          },
        })
      },
    })
    const user = (id: string): UIMessage => ({ id, role: 'user', parts: [] })
    update([user('first')], true)
    source.enqueue({ type: 'text-start', id: 'answer-1' })
    await eventually(() =>
      expect(runs.getSnapshot(conversationId)?.chunkCount).toBe(1),
    )
    const answered = [
      user('first'),
      { id: 'reply', role: 'assistant' as const, parts: [] },
      user('second'),
    ]
    update(answered, true)
    source.enqueue({ type: 'text-start', id: 'answer-2' })
    await eventually(() =>
      expect(runs.getSnapshot(conversationId)?.chunkCount).toBe(2),
    )

    const app = route(runs)
    const state = await (await app.request(`/${conversationId}/state`)).json()
    expect(state).toMatchObject({ messages: answered, replayFrom: 1 })
    const joined = await app.request(`/${conversationId}/stream?from=1`)
    const older = await app.request(`/${conversationId}/stream`)
    source.close()
    const text = await joined.text()
    expect(text).toContain('answer-2')
    expect(text).not.toContain('answer-1')
    expect(await older.text()).toContain('answer-1')
  })

  it('streams complete panel assignments to the extension over SSE', async () => {
    const runs = new ConversationRuns()
    await runs.start({
      conversationId: crypto.randomUUID(),
      messages: [],
      panelTabIds: [42],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })

    const response = await route(runs).request(
      'http://localhost/panels',
      { headers: { Host: 'localhost' } },
      localServer,
    )
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    const first = await reader?.read()
    const text = new TextDecoder().decode(first?.value)
    expect(text).toContain('"assignments"')
    expect(text).toContain('"tabId":42')
    await reader?.cancel()
  })

  it('cancels a run through the explicit stop endpoint', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })

    const response = await route(runs).request(
      `http://localhost/${conversationId}/stop`,
      {
        method: 'POST',
        headers: { Host: 'localhost', Origin: 'chrome-extension://assistant' },
      },
      localServer,
    )

    expect(await response.json()).toEqual({ stopped: true })
    expect(runs.getSnapshot(conversationId)?.status).toBe('aborted')
  })

  it('moves a replaced tab routing and glow to its new tab id', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      panelTabIds: [42],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })
    runs.activeRun(conversationId)?.markWorkingTabs([42])
    const response = await route(runs).request(
      'http://localhost/panels/replace',
      {
        method: 'POST',
        headers: {
          Host: 'localhost',
          Origin: 'chrome-extension://assistant',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fromTabId: 42, toTabId: 43 }),
      },
      localServer,
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    const assignments = runs.subscribePanelAssignments().getReader()
    const state = (await assignments.read()).value
    expect(
      state?.assignments.map(({ tabId, conversationId }) => ({
        tabId,
        conversationId,
      })),
    ).toEqual([{ tabId: 43, conversationId }])
    expect(state?.workingTabs?.map(({ tabId }) => tabId)).toEqual([43])
    await assignments.cancel()
    await runs.stop(conversationId)
  })

  it('refuses moving a panel from an untrusted origin', async () => {
    const runs = new ConversationRuns()
    const response = await route(runs).request(
      'http://localhost/panels/replace',
      {
        method: 'POST',
        headers: {
          Host: 'localhost',
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fromTabId: 42, toTabId: 43 }),
      },
      localServer,
    )
    expect(response.status).toBe(403)
  })

  it('refuses a stop from an untrusted origin and leaves the run going', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })
    const app = route(runs)

    const fromWebPage = await app.request(
      `http://localhost/${conversationId}/stop`,
      {
        method: 'POST',
        headers: { Host: 'localhost', Origin: 'https://evil.example' },
      },
      localServer,
    )
    const withoutOrigin = await app.request(
      `http://localhost/${conversationId}/stop`,
      { method: 'POST', headers: { Host: 'localhost' } },
      localServer,
    )

    expect(fromWebPage.status).toBe(403)
    expect(withoutOrigin.status).toBe(403)
    expect(runs.getSnapshot(conversationId)?.status).toBe('running')
    await runs.stop(conversationId)
  })
})

function route(runs: ConversationRuns) {
  return createChatRoutes({
    browser: {} as never,
    browserMcp: {} as never,
    serverPort: 9000,
    conversationRuns: runs,
  })
}

async function eventually(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion()
      return
    } catch {
      await Promise.resolve()
    }
  }
  assertion()
}
