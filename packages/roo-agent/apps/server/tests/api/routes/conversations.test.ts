import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UIMessage } from 'ai'
import { createConversationRoutes } from '../../../src/api/routes/conversations'
import { matchesUserHistorySearch } from '../../../src/lib/conversations/conversation-search'
import {
  type ConversationDetail,
  type ConversationStore,
  type ConversationSummary,
  type ForkConversationInput,
  type ForkConversationResult,
  type PinConversationTarget,
  type SaveConversationInput,
  sliceForFork,
} from '../../../src/lib/conversations/conversation-store'
import {
  ensureSandboxWorkspace,
  sandboxWorkspacePath,
} from '../../../src/tools/sandbox/workspace'

const CONVERSATION_ID = '00000000-0000-4000-8000-000000000001'
const FORK_ID = '00000000-0000-4000-8000-0000000000f1'

describe('the scratch files of a chat deleted from History', () => {
  const previous = process.env.ROO_DIR
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'roo-delete-chat-'))
    process.env.ROO_DIR = dir
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.ROO_DIR
    else process.env.ROO_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })

  const remove = (
    store: MemoryConversationStore & {
      isNamedByBranch?: () => Promise<boolean>
    },
    beforeDelete?: () => Promise<void>,
  ) =>
    createConversationRoutes({ store, beforeDelete }).request(
      `/${CONVERSATION_ID}`,
      { method: 'DELETE' },
    )
  const savedChat = () =>
    new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])

  it('go with the chat, and only those of that chat', async () => {
    const folder = await ensureSandboxWorkspace(CONVERSATION_ID)
    const other = await ensureSandboxWorkspace(FORK_ID)
    writeFileSync(join(folder, 'notes.txt'), 'notes')
    expect((await remove(savedChat())).status).toBe(200)
    expect(existsSync(folder)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  it('stay when the chat could not be deleted', async () => {
    const folder = await ensureSandboxWorkspace(CONVERSATION_ID)
    const store = savedChat()
    store.delete = async () => {
      throw new Error('database is locked')
    }
    expect((await remove(store)).status).toBe(500)
    expect(existsSync(folder)).toBe(true)
  })

  it('stay when its run could not be stopped', async () => {
    const folder = await ensureSandboxWorkspace(CONVERSATION_ID)
    await remove(savedChat(), async () => {
      throw new Error('runtime gone')
    })
    expect(existsSync(folder)).toBe(true)
  })

  it('stay while a branch of the chat names them', async () => {
    const folder = await ensureSandboxWorkspace(CONVERSATION_ID)
    const store = Object.assign(savedChat(), {
      isNamedByBranch: async () => true,
    })
    await remove(store)
    expect(existsSync(folder)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'are removed without following a link',
    async () => {
      const elsewhere = join(dir, 'elsewhere')
      mkdirSync(elsewhere)
      writeFileSync(join(elsewhere, 'keep.txt'), 'keep')
      const folder = await ensureSandboxWorkspace(CONVERSATION_ID)
      symlinkSync(elsewhere, join(folder, 'link'))
      await remove(savedChat())
      expect(existsSync(folder)).toBe(false)
      expect(existsSync(join(elsewhere, 'keep.txt'))).toBe(true)

      symlinkSync(elsewhere, sandboxWorkspacePath(CONVERSATION_ID))
      await remove(savedChat())
      expect(existsSync(join(elsewhere, 'keep.txt'))).toBe(true)
    },
  )
})

describe('conversation routes', () => {
  it('lists conversation summaries', async () => {
    const store = new MemoryConversationStore([
      detail(CONVERSATION_ID, 'latest question'),
    ])
    const routes = createConversationRoutes({ store })

    const response = await routes.request('/')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      conversations: [
        { id: CONVERSATION_ID, lastUserMessage: 'latest question' },
      ],
    })
  })

  it('searches the title and user messages when q is given', async () => {
    const conversation: ConversationDetail = {
      id: CONVERSATION_ID,
      lastUserMessage: 'thanks',
      targetType: 'browseros',
      lastMessagedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'Lisbon hotels' }],
        },
        {
          id: 'a1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Try the Alfama' }],
        },
        {
          id: 'u2',
          role: 'user',
          parts: [{ type: 'text', text: 'thanks' }],
        },
      ],
    }
    const routes = createConversationRoutes({
      store: new MemoryConversationStore([conversation]),
    })

    const lisbon = await routes.request('/?q=lisbon')
    expect(lisbon.status).toBe(200)
    expect(await lisbon.json()).toMatchObject({
      conversations: [{ id: CONVERSATION_ID }],
    })
    const replies = await routes.request('/?q=alfama')
    expect(await replies.json()).toEqual({ conversations: [] })
    const title = await routes.request('/?q=thanks')
    expect(await title.json()).toMatchObject({
      conversations: [{ id: CONVERSATION_ID }],
    })
  })

  it('searches a long pasted text by its beginning instead of refusing it', async () => {
    const long = 'find me a quiet hotel near the river '.repeat(10).trim()
    const conversation = {
      ...detail(CONVERSATION_ID, long),
      lastUserMessage: long.slice(0, 200),
    }
    const routes = createConversationRoutes({
      store: new MemoryConversationStore([conversation]),
    })
    const response = await routes.request(`/?q=${encodeURIComponent(long)}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      conversations: [{ id: CONVERSATION_ID }],
    })
  })

  it('loads a conversation with its full message blob', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const routes = createConversationRoutes({ store })

    const response = await routes.request(`/${CONVERSATION_ID}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      conversation: { id: CONVERSATION_ID, messages: [{ id: 'u1' }] },
    })
  })

  it('forks a conversation through a message and exposes its lineage', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const routes = createConversationRoutes({ store })

    const response = await routes.request(`/${CONVERSATION_ID}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'u1' }),
    })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      conversation: {
        id: FORK_ID,
        forkedFromConversationId: CONVERSATION_ID,
        forkedFromMessageId: 'u1',
        messages: [{ id: 'u1' }],
      },
    })

    const loaded = await routes.request(`/${FORK_ID}`)
    expect(await loaded.json()).toMatchObject({
      conversation: { forkedFromConversationId: CONVERSATION_ID },
    })
    // The source is untouched.
    expect((await store.get(CONVERSATION_ID))?.messages).toHaveLength(1)
  })

  it('answers 404 when forking from an unknown message', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const routes = createConversationRoutes({ store })
    const response = await routes.request(`/${CONVERSATION_ID}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'missing', mode: 'before' }),
    })
    expect(response.status).toBe(404)
  })

  it('accepts a long message as a bounded prefix plus its length', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const routes = createConversationRoutes({ store })
    const hint = {
      role: 'user',
      text: 'x'.repeat(2_000),
      occurrence: 0,
      length: 250_000,
    }
    const response = await routes.request(`/${CONVERSATION_ID}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'u1', hint }),
    })
    expect(response.status).toBe(201)
    expect(store.lastFork?.hint).toEqual(hint)
  })

  it('returns 404 for an unknown conversation', async () => {
    const routes = createConversationRoutes({
      store: new MemoryConversationStore([]),
    })
    expect((await routes.request(`/${CONVERSATION_ID}`)).status).toBe(404)
  })

  it('rejects a non-uuid conversation id', async () => {
    const routes = createConversationRoutes({
      store: new MemoryConversationStore([]),
    })
    expect((await routes.request('/not-a-uuid')).status).toBe(400)
  })

  it('deletes a conversation', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const routes = createConversationRoutes({ store })

    expect(
      (await routes.request(`/${CONVERSATION_ID}`, { method: 'DELETE' }))
        .status,
    ).toBe(200)
    expect(
      (await routes.request(`/${CONVERSATION_ID}`, { method: 'DELETE' }))
        .status,
    ).toBe(404)
  })

  it('stops the run of a conversation before deleting it, even if that fails', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const calls: string[] = []
    const routes = createConversationRoutes({
      store,
      beforeDelete: async (conversationId) => {
        calls.push(`cleanup:${conversationId}`)
        // The row is still there while the run is being stopped.
        calls.push(`row:${Boolean(await store.get(conversationId))}`)
        throw new Error('runtime gone')
      },
    })

    const response = await routes.request(`/${CONVERSATION_ID}`, {
      method: 'DELETE',
    })
    expect(response.status).toBe(200)
    expect(calls).toEqual([`cleanup:${CONVERSATION_ID}`, 'row:true'])
    expect(await store.get(CONVERSATION_ID)).toBeNull()
  })

  it('imports a conversation via put, preserving lastMessagedAt', async () => {
    const store = new MemoryConversationStore([])
    const routes = createConversationRoutes({ store })

    const response = await routes.request(`/${CONVERSATION_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        ],
        lastMessagedAt: 42,
      }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      imported: true,
      conversation: {
        id: CONVERSATION_ID,
        lastMessagedAt: 42,
        targetType: 'browseros',
      },
    })
    expect((await store.get(CONVERSATION_ID))?.messages).toHaveLength(1)
  })

  it('does not overwrite an existing conversation on import', async () => {
    const store = new MemoryConversationStore([
      detail(CONVERSATION_ID, 'newer'),
    ])
    const routes = createConversationRoutes({ store })

    const response = await routes.request(`/${CONVERSATION_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ id: 'legacy', role: 'user', parts: [] }],
        lastMessagedAt: 1,
      }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ imported: false })
    expect((await store.get(CONVERSATION_ID))?.messages[0]?.id).toBe('u1')
  })

  it('pins a conversation to a provider and model, then clears it', async () => {
    const store = new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')])
    const routes = createConversationRoutes({ store })

    const pinned = await routes.request(`/${CONVERSATION_ID}/pin`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'openai-1', modelId: 'gpt-5.5' }),
    })
    expect(pinned.status).toBe(200)
    expect(await pinned.json()).toMatchObject({
      conversation: { providerId: 'openai-1', modelId: 'gpt-5.5' },
    })

    const cleared = await routes.request(`/${CONVERSATION_ID}/pin`, {
      method: 'DELETE',
    })
    expect(cleared.status).toBe(200)
    const clearedBody = (await cleared.json()) as {
      conversation: Record<string, unknown>
    }
    expect('providerId' in clearedBody.conversation).toBe(false)
    expect('modelId' in clearedBody.conversation).toBe(false)
    expect('pinnedAt' in clearedBody.conversation).toBe(false)
  })

  it('rejects a pin with neither a provider nor a model', async () => {
    const routes = createConversationRoutes({
      store: new MemoryConversationStore([detail(CONVERSATION_ID, 'hi')]),
    })
    const response = await routes.request(`/${CONVERSATION_ID}/pin`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(response.status).toBe(400)
  })
})

function detail(id: string, lastUserMessage: string): ConversationDetail {
  const messages: UIMessage[] = [
    {
      id: 'u1',
      role: 'user',
      parts: [{ type: 'text', text: lastUserMessage }],
    },
  ]
  return {
    id,
    lastUserMessage,
    targetType: 'browseros',
    lastMessagedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    messages,
  }
}

class MemoryConversationStore
  implements
    Pick<
      ConversationStore,
      'list' | 'get' | 'save' | 'insertIfAbsent' | 'pin' | 'delete' | 'fork'
    >
{
  private readonly byId = new Map<string, ConversationDetail>()

  constructor(seed: ConversationDetail[]) {
    for (const conversation of seed)
      this.byId.set(conversation.id, conversation)
  }

  async list(): Promise<ConversationSummary[]> {
    return [...this.byId.values()]
  }

  async searchHistory(query: string): Promise<ConversationSummary[]> {
    return [...this.byId.values()].filter((conversation) =>
      matchesUserHistorySearch(conversation, query),
    )
  }

  async get(id: string): Promise<ConversationDetail | null> {
    return this.byId.get(id) ?? null
  }

  async save(input: SaveConversationInput): Promise<ConversationSummary> {
    const timestamp = input.lastMessagedAt ?? 1
    const conversation: ConversationDetail = {
      id: input.id,
      messages: input.messages,
      targetType: input.targetType,
      origin: input.origin,
      agentId: input.agentId,
      lastUserMessage: undefined,
      lastMessagedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    this.byId.set(input.id, conversation)
    return conversation
  }

  async insertIfAbsent(
    input: SaveConversationInput,
  ): Promise<ConversationSummary | null> {
    if (this.byId.has(input.id)) return null
    return this.save(input)
  }

  async pin(
    id: string,
    target: PinConversationTarget | null,
  ): Promise<ConversationSummary | null> {
    const existing = this.byId.get(id)
    if (!existing) return null
    const next: ConversationDetail = {
      ...existing,
      providerId: target?.providerId,
      modelId: target?.modelId,
      pinnedAt: target ? 2 : undefined,
    }
    this.byId.set(id, next)
    return next
  }

  async delete(id: string): Promise<boolean> {
    return this.byId.delete(id)
  }

  lastFork?: ForkConversationInput

  async fork(input: ForkConversationInput): Promise<ForkConversationResult> {
    this.lastFork = input
    const source = this.byId.get(input.sourceId)
    if (!source) return { ok: false, reason: 'source_not_found' }
    const messages = sliceForFork(source.messages, input.messageId, input.mode)
    if (!messages) return { ok: false, reason: 'message_not_found' }
    const conversation: ConversationDetail = {
      ...source,
      id: input.newId ?? FORK_ID,
      messages,
      forkedFromConversationId: source.id,
      forkedFromMessageId: input.messageId,
    }
    this.byId.set(conversation.id, conversation)
    return { ok: true, conversation }
  }
}
