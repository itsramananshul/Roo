import { describe, expect, it } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import { createChatRoutes } from '../../../src/api/routes/chat'
import { createSearchRoutes } from '../../../src/api/routes/search'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'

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
