import { describe, expect, it } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { createChatRoutes } from '../../../src/api/routes/chat'
import { createSearchRoutes } from '../../../src/api/routes/search'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import {
  AskUserBroker,
  type AskUserKind,
} from '../../../src/lib/ask-user/ask-user-broker'

const localServer = {
  server: { requestIP: () => ({ address: '127.0.0.1' }) },
} as never
const appHeaders = {
  Host: 'localhost',
  Origin: 'chrome-extension://assistant',
  'Content-Type': 'application/json',
}

describe('/chat steer queue routes', () => {
  it('queues with a client id, lists, edits, cancels, and refuses once delivered', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    let source!: ReadableStreamDefaultController<UIMessageChunk>
    await runs.start({
      conversationId,
      messages: [],
      createStream: () =>
        new ReadableStream<UIMessageChunk>({
          start(controller) {
            source = controller
          },
        }),
    })
    const app = createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
      conversationRuns: runs,
    })
    const call = (path: string, method: string, body?: unknown) =>
      app.request(
        `http://localhost/${conversationId}${path}`,
        {
          method,
          headers: appHeaders,
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        localServer,
      )

    const steerId = crypto.randomUUID()
    const posted = await call('/steer', 'POST', {
      message: 'also the footer',
      id: steerId,
    })
    expect(posted.status).toBe(202)
    expect(await posted.json()).toMatchObject({
      accepted: true,
      steer: { id: steerId, text: 'also the footer', state: 'queued' },
    })
    // As long as an ordinary message may be: a pasted document, say.
    const long = 'x'.repeat(40_000)
    const pasted = await call('/steer', 'POST', { message: long })
    expect(pasted.status).toBe(202)
    const pastedId = ((await pasted.json()) as { steer: { id: string } }).steer
      .id
    expect(
      (await call(`/steers/${pastedId}`, 'PATCH', { text: `${long}!` })).status,
    ).toBe(200)
    await call(`/steers/${pastedId}`, 'DELETE')
    const second = (await (
      await call('/steer', 'POST', { message: 'and the header' })
    ).json()) as { steer: { id: string } }

    const listed = await call('/steers', 'GET')
    expect(
      ((await listed.json()) as { steers: { id: string }[] }).steers.map(
        (steer) => steer.id,
      ),
    ).toEqual([steerId, second.steer.id])

    const edited = await call(`/steers/${steerId}`, 'PATCH', {
      text: 'only the footer',
    })
    expect(edited.status).toBe(200)
    expect(await edited.json()).toMatchObject({
      steer: { text: 'only the footer' },
    })

    expect((await call(`/steers/${second.steer.id}`, 'DELETE')).status).toBe(
      200,
    )
    expect((await call('/steers/unknown', 'DELETE')).status).toBe(404)

    // The model step takes the queue; the steer is now the agent's.
    expect(runs.takeSteers(conversationId)).toEqual(['only the footer'])
    const late = await call(`/steers/${steerId}`, 'PATCH', { text: 'x' })
    expect(late.status).toBe(409)
    expect(await late.json()).toMatchObject({ reason: 'delivered' })
    expect((await call(`/steers/${steerId}`, 'DELETE')).status).toBe(409)

    source.close()
  })

  it('keeps the tab a message was sent from, and the message if that tab is unknown', async () => {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    await runs.start({
      conversationId,
      messages: [],
      createStream: () => new ReadableStream<UIMessageChunk>(),
    })
    let isBroken = false
    const app = createChatRoutes({
      browser: {
        resolveTabIds: async () => {
          if (isBroken) throw new Error('no browser')
          return new Map([[102, 2]])
        },
      } as never,
      browserMcp: {} as never,
      serverPort: 9000,
      conversationRuns: runs,
    })
    const steer = async (body: object) => {
      const response = await app.request(
        `http://localhost/${conversationId}/steer`,
        { method: 'POST', headers: appHeaders, body: JSON.stringify(body) },
        localServer,
      )
      expect(response.status).toBe(202)
      // Other clients, such as the phone, don't get to see the tab.
      expect(await response.text()).not.toContain('here.test')
    }
    const browserContext = {
      windowId: 1,
      activeTab: { id: 102, url: 'https://here.test/', title: 'Here' },
    }
    await steer({ message: 'do it here', browserContext })
    isBroken = true
    await steer({ message: 'and here', browserContext })
    await steer({ message: 'from the phone' })
    expect(
      runs.queuedSteers(conversationId).map((queued) => queued.browserContext),
    ).toEqual([
      {
        windowId: 1,
        activeTab: { ...browserContext.activeTab, pageId: 2 },
      },
      browserContext,
      undefined,
    ])
    await runs.stop(conversationId)
  })

  it('answers 409 to a steer when nothing is running', async () => {
    const app = createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
      conversationRuns: new ConversationRuns(),
    })
    const response = await app.request(
      `http://localhost/${crypto.randomUUID()}/steer`,
      {
        method: 'POST',
        headers: appHeaders,
        body: JSON.stringify({ message: 'hello' }),
      },
      localServer,
    )
    expect(response.status).toBe(409)
  })
})

describe('/chat steer now routes', () => {
  async function liveRun() {
    const runs = new ConversationRuns()
    const conversationId = crypto.randomUUID()
    let source!: ReadableStreamDefaultController<UIMessageChunk>
    let interrupts = 0
    await runs.start({
      conversationId,
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => {
          interrupts += 1
          return true
        })
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            source = controller
          },
        })
      },
    })
    const app = createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
      conversationRuns: runs,
    })
    const call = (
      path: string,
      body?: unknown,
      headers: Record<string, string> = appHeaders,
    ) =>
      app.request(
        `http://localhost/${conversationId}${path}`,
        {
          method: 'POST',
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        localServer,
      )
    return {
      runs,
      conversationId,
      call,
      interrupts: () => interrupts,
      close: () => source.close(),
    }
  }

  it('sends a new message with now and interrupts the turn once', async () => {
    const run = await liveRun()
    const id = crypto.randomUUID()
    const posted = await run.call('/steer', {
      message: 'stop and use the other tab',
      id,
      now: true,
    })
    expect(posted.status).toBe(202)
    expect(await posted.json()).toMatchObject({
      accepted: true,
      interrupted: true,
      steer: { id, text: 'stop and use the other tab' },
    })
    // A retried POST is the same steer and the same interrupt.
    const retried = await run.call('/steer', {
      message: 'stop and use the other tab',
      id,
      now: true,
    })
    expect(retried.status).toBe(202)
    expect(run.interrupts()).toBe(1)
    expect(run.runs.listSteers(run.conversationId)).toHaveLength(1)

    // A plain send keeps today's queue behavior.
    const plain = await run.call('/steer', { message: 'and then close it' })
    expect(await plain.json()).toMatchObject({ interrupted: false })
    run.close()
  })

  it('promotes a queued chip: 202, then 404 for unknown and 409 once delivered', async () => {
    const run = await liveRun()
    const chip = run.runs.enqueueSteer(run.conversationId, 'skip the survey')
    const taken = run.runs.enqueueSteer(run.conversationId, 'already sent')
    if (!chip || !taken) throw new Error('steer was not queued')

    expect((await run.call('/steers/unknown/now')).status).toBe(404)

    const promoted = await run.call(`/steers/${chip.id}/now`)
    expect(promoted.status).toBe(202)
    expect(await promoted.json()).toMatchObject({
      interrupted: true,
      steer: { id: chip.id, text: 'skip the survey' },
    })
    expect((await run.call(`/steers/${chip.id}/now`)).status).toBe(202)
    expect(run.interrupts()).toBe(1)

    // The next turn took the queue: the agent has both messages now.
    run.runs.takeTurnSteers(run.conversationId)
    const late = await run.call(`/steers/${taken.id}/now`)
    expect(late.status).toBe(409)
    expect(await late.json()).toMatchObject({ reason: 'delivered' })
    run.close()
  })

  it('answers 409 when nothing is running and 403 to an untrusted origin', async () => {
    const run = await liveRun()
    const chip = run.runs.enqueueSteer(run.conversationId, 'x')
    if (!chip) throw new Error('steer was not queued')

    const forbidden = await run.call(`/steers/${chip.id}/now`, undefined, {
      ...appHeaders,
      Origin: 'https://evil.example',
    })
    expect(forbidden.status).toBe(403)
    const forbiddenSend = await run.call(
      '/steer',
      { message: 'y', now: true },
      { ...appHeaders, Origin: 'https://evil.example' },
    )
    expect(forbiddenSend.status).toBe(403)
    expect(run.interrupts()).toBe(0)

    run.close()
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (run.runs.getSnapshot(run.conversationId)?.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    const idle = await run.call(`/steers/${chip.id}/now`)
    expect(idle.status).toBe(409)
    expect(await idle.json()).toMatchObject({ reason: 'not_running' })
    const idleSend = await run.call('/steer', { message: 'z', now: true })
    expect(idleSend.status).toBe(409)
    expect(await idleSend.json()).toMatchObject({
      accepted: false,
      interrupted: false,
    })
  })
})

describe('/search', () => {
  it('combines conversation hits and memory notes', async () => {
    const routes = createSearchRoutes({
      conversations: {
        search: async (query, limit) => [
          {
            conversationId: 'c1',
            messageId: 'm1',
            role: 'user',
            snippet: `about ${query}`,
            highlights: [[6, 6 + query.length]],
            score: 100,
            updatedAt: 1,
            lastMessagedAt: 1,
            title: `limit ${limit}`,
          },
        ],
      },
      memory: {
        listNotes: async () => [
          {
            id: 'n1',
            text: 'Prefers aisle seats',
            kind: 'preference',
            source: 'explicit',
            conversationId: null,
            createdAt: 1,
            updatedAt: 1,
            lastUsedAt: null,
            useCount: 0,
            pinned: false,
          },
        ],
      },
    })
    const response = await routes.request('/?q=seats&limit=5')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      query: 'seats',
      conversations: [{ messageId: 'm1', title: 'limit 5' }],
      memory: [{ id: 'n1' }],
    })
  })

  it('reports memory as unavailable instead of empty when its index fails', async () => {
    const routes = createSearchRoutes({
      conversations: { search: async () => [] },
      memory: {
        listNotes: async () => {
          throw new Error('no fts table')
        },
      },
    })
    const body = (await (await routes.request('/?q=x')).json()) as {
      memory: unknown
    }
    expect(body.memory).toBeNull()
  })

  it('rejects an empty query', async () => {
    const routes = createSearchRoutes({
      conversations: { search: async () => [] },
      memory: { listNotes: async () => [] },
    })
    expect((await routes.request('/?q=%20')).status).toBe(400)
  })
})

describe('a message written while the agent waits for an answer', () => {
  async function send(kinds: AskUserKind[]) {
    const broker = new AskUserBroker()
    const runs = new ConversationRuns({ askUser: broker })
    const conversationId = crypto.randomUUID()
    let interrupts = 0
    await runs.start({
      conversationId,
      messages: [],
      createStream: (_signal, _runId, _update, steer) => {
        steer.onInterrupt(() => {
          interrupts += 1
          return true
        })
        return new ReadableStream<UIMessageChunk>()
      },
    })
    for (const kind of kinds) {
      broker.register({ conversationId, kind, question: 'Which one?' })
    }
    const app = createChatRoutes({
      browser: {} as never,
      browserMcp: {} as never,
      serverPort: 9000,
      conversationRuns: runs,
    })
    await app.request(
      `http://localhost/${conversationId}/steer`,
      {
        method: 'POST',
        headers: appHeaders,
        body: JSON.stringify({ message: 'the second one' }),
      },
      localServer,
    )
    return {
      interrupts,
      open: broker.list(conversationId).length,
      next: runs.takeTurnSteers(conversationId),
    }
  }

  it('takes the place of a question at once', async () => {
    expect(await send(['question'])).toEqual({
      interrupts: 1,
      open: 0,
      next: ['the second one'],
    })
  })

  it('reaches the agent at once and leaves the card of a takeover open', async () => {
    expect(await send(['takeover'])).toEqual({
      interrupts: 1,
      open: 1,
      next: ['the second one'],
    })
  })

  it('leaves an approval to its button', async () => {
    expect(await send(['question', 'approval'])).toMatchObject({
      interrupts: 0,
      open: 2,
    })
  })

  it('stays an ordinary message when nothing is asked', async () => {
    expect(await send([])).toMatchObject({ interrupts: 0 })
  })
})
