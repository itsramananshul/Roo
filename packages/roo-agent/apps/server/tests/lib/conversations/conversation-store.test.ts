import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UIMessage } from 'ai'
import { GOAL_CONTINUE_MESSAGE } from '../../../src/agent/goals'
import { savedBy } from '../../../src/api/services/conversation-owners'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { closeDb, getDb, initializeDb } from '../../../src/lib/db'
import { dbMemoryStore } from '../../../src/lib/memory/memory-store'

describe('DbConversationStore', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  test('round-trips the full message blob through get', async () => {
    const store = createStore()
    const messages = [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')]
    await store.save({ id: CONVERSATION_ID, messages, targetType: 'browseros' })

    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.messages).toEqual(messages)
    expect(detail?.targetType).toBe('browseros')
    expect(await store.get('00000000-0000-4000-8000-0000000000ff')).toBeNull()
  })

  test('knows when a branch still names the files of its source', async () => {
    const store = createStore()
    const chat = (id: string, text: string) =>
      store.save({
        id,
        messages: [userMessage('u1', 'go'), assistantMessage('a1', text)],
        targetType: 'browseros',
      })
    const plain = '00000000-0000-4000-8000-0000000000aa'
    await chat(CONVERSATION_ID, `Wrote /data/sandbox/${CONVERSATION_ID}/a.txt`)
    await chat(plain, 'Nothing written')
    expect(await store.isNamedByBranch(CONVERSATION_ID)).toBe(false)

    for (const id of [CONVERSATION_ID, plain])
      expect(
        await store.fork({ sourceId: id, messageId: 'a1', mode: 'through' }),
      ).toMatchObject({ ok: true })
    expect(await store.isNamedByBranch(CONVERSATION_ID)).toBe(true)
    expect(await store.isNamedByBranch(plain)).toBe(false)
  })

  describe('a save that leaves out saved messages', () => {
    const saved = [
      userMessage('u1', 'one'),
      assistantMessage('a1', 'first'),
      userMessage('u2', 'two'),
      assistantMessage('a2', 'second'),
    ]
    const save = async (
      messages: UIMessage[],
      more: { removes?: string[]; agentId?: string } = {},
    ) => {
      const store = createStore()
      const chat = { id: CONVERSATION_ID, targetType: 'browseros' as const }
      await store.save({ ...chat, messages: saved })
      await store.save({
        ...chat,
        ...(more.agentId && { targetType: 'claude' }),
        ...more,
        messages,
      })
      return (await store.get(CONVERSATION_ID))?.messages ?? []
    }
    const ids = (messages: UIMessage[]) => messages.map(({ id }) => id)

    test('keeps the whole chat when it only has the new message', async () => {
      const messages = await save([userMessage('u3', 'three')])
      expect(messages).toEqual([...saved, userMessage('u3', 'three')])
    })

    test('keeps it when it has nothing at all', async () => {
      expect(await save([])).toEqual(saved)
    })

    test('keeps each one behind the message it followed', async () => {
      const [u1, , u2] = saved
      const messages = await save([u1, u2, userMessage('u3', 'three')])
      expect(ids(messages)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3'])
    })

    test('takes the new text of a message it does have', async () => {
      const longer = assistantMessage('a2', 'second, and more')
      expect(await save([longer])).toEqual([...saved.slice(0, 3), longer])
    })

    test('leaves out only what it names', async () => {
      const messages = await save([userMessage('u3', 'three')], {
        removes: ['a2', 'never-saved'],
      })
      expect(ids(messages)).toEqual(['u1', 'a1', 'u2', 'u3'])
    })

    test('keeps what another agent said as that agent said it', async () => {
      const messages = await save([userMessage('u3', 'three')], {
        agentId: 'agent-1',
      })
      expect(ids(messages)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3'])
      expect(messages.map((each) => savedBy(each))).toEqual([
        'browseros',
        'browseros',
        'browseros',
        'browseros',
        undefined,
      ])
    })

    test('knows replies that were saved without an id', async () => {
      const store = createStore()
      const chat = { id: CONVERSATION_ID, targetType: 'browseros' as const }
      await store.save({
        ...chat,
        messages: [userMessage('u1', 'one'), assistantMessage('', 'first')],
      })
      const read = (await store.get(CONVERSATION_ID))?.messages ?? []
      await store.save({
        ...chat,
        messages: [...read, userMessage('u2', 'two')],
      })
      const messages = (await store.get(CONVERSATION_ID))?.messages ?? []
      expect(ids(messages)).toEqual(['u1', 'saved-1', 'u2'])
    })
  })

  test('keeps a pin only while the same owner continues the chat', async () => {
    const store = createStore()
    const browseros = {
      id: CONVERSATION_ID,
      targetType: 'browseros' as const,
      messages: [userMessage('u1', 'plan')],
    }
    await store.save({
      ...browseros,
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
    })

    // A later turn on the same provider keeps the pin it did not name.
    const kept = await store.save({
      ...browseros,
      messages: [userMessage('u2', 'go on')],
    })
    expect(kept.providerId).toBe('openai-1')
    expect(kept.modelId).toBe('gpt-5.5')

    // Moving to a coding agent drops the old provider and its model.
    const moved = await store.save({
      id: CONVERSATION_ID,
      targetType: 'claude',
      agentId: 'claude-1',
      messages: [userMessage('u3', 'and now?')],
    })
    expect(moved.targetType).toBe('claude')
    expect(moved.agentId).toBe('claude-1')
    expect(moved.providerId).toBeUndefined()
    expect(moved.modelId).toBeUndefined()
    const listed = (await store.list()).find(
      (row) => row.id === CONVERSATION_ID,
    )
    expect(listed?.providerId).toBeUndefined()
    expect(listed?.modelId).toBeUndefined()

    // An agent's own pinned model stays while the same agent continues.
    const agentPin = await store.save({
      id: CONVERSATION_ID,
      targetType: 'claude',
      agentId: 'claude-1',
      modelId: 'claude-opus',
      messages: [userMessage('u4', 'back')],
    })
    expect(agentPin.modelId).toBe('claude-opus')
    const sameAgent = await store.save({
      id: CONVERSATION_ID,
      targetType: 'claude',
      agentId: 'claude-1',
      messages: [userMessage('u5', 'again')],
    })
    expect(sameAgent.modelId).toBe('claude-opus')

    // A row already stored with the old provider pin is cleaned on its next
    // save by the same agent.
    await store.save({
      id: CONVERSATION_ID,
      targetType: 'claude',
      agentId: 'claude-1',
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
      messages: [userMessage('u6', 'legacy')],
    })
    const cleaned = await store.save({
      id: CONVERSATION_ID,
      targetType: 'claude',
      agentId: 'claude-1',
      messages: [userMessage('u7', 'cleaned')],
    })
    expect(cleaned.providerId).toBeUndefined()
    expect(cleaned.modelId).toBeUndefined()
  })

  test('list returns summaries without the message blob, newest first', async () => {
    const store = createStore()
    await store.save({
      id: idFor(1),
      messages: [userMessage('u1', 'first')],
      targetType: 'browseros',
    })
    await sleep(5)
    await store.save({
      id: idFor(2),
      messages: [userMessage('u2', 'second')],
      targetType: 'browseros',
    })

    const summaries = await store.list()
    expect(summaries.map((s) => s.id)).toEqual([idFor(2), idFor(1)])
    expect('messages' in summaries[0]).toBe(false)
    expect(summaries[0].lastUserMessage).toBe('second')
  })

  test('deleting a conversation also forgets its recall summary', async () => {
    const store = createStore()
    for (const id of [idFor(1), idFor(2)]) {
      await store.save({
        id,
        messages: [userMessage('u1', 'plan the trip')],
        targetType: 'browseros',
      })
      await dbMemoryStore.upsertSummary({
        conversationId: id,
        summary: 'The user is planning a surprise trip to Lisbon.',
      })
    }

    expect(await store.delete(idFor(1))).toBe(true)

    const left = await dbMemoryStore.listSummaries()
    expect(left.map((s) => s.conversationId)).toEqual([idFor(2)])
    // A later chat must not be told about the deleted one either.
    const recalled = await dbMemoryStore.retrieve(idFor(3), 'Lisbon trip')
    expect(recalled.summaries.map((s) => s.conversationId)).toEqual([idFor(2)])
  })

  test('save upserts messages while preserving createdAt', async () => {
    const store = createStore()
    const first = await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'one')],
      targetType: 'browseros',
    })
    await sleep(5)
    const second = await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'one'), assistantMessage('a1', 'two')],
      targetType: 'browseros',
    })

    expect(second.createdAt).toBe(first.createdAt)
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt)
    expect(second.lastMessagedAt).toBeGreaterThan(first.lastMessagedAt)
    expect((await store.get(CONVERSATION_ID))?.messages).toHaveLength(2)
  })

  test('lastUserMessage reflects the most recent user turn', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [
        userMessage('u1', 'q1'),
        assistantMessage('a1', 'ans1'),
        userMessage('u2', 'q2'),
        assistantMessage('a2', 'ans2'),
      ],
      targetType: 'browseros',
    })

    const summaries = await store.list()
    expect(summaries[0].lastUserMessage).toBe('q2')
  })

  test('lastUserMessage skips notes the server wrote', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [
        userMessage('u1', 'book a table'),
        assistantMessage('a1', 'Looking.'),
        {
          ...userMessage('n1', 'Roo restarted while you were working'),
          metadata: { runResumed: true },
        },
        assistantMessage('a2', 'Back on it.'),
        {
          ...userMessage('n2', 'Your previous reply was cut off'),
          metadata: { turnContinued: true },
        },
        {
          ...userMessage('n3', 'The user changed the access mode'),
          metadata: { accessModeChanged: true },
        },
        assistantMessage('a3', 'Booked.'),
      ],
      targetType: 'browseros',
    })

    const summaries = await store.list()
    expect(summaries[0].lastUserMessage).toBe('book a table')
  })

  test('lastUserMessage leaves out a goal continuation', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [
        userMessage('u1', 'use the EU account'),
        assistantMessage('a1', 'Working on it.'),
        userMessage('g1', GOAL_CONTINUE_MESSAGE),
        assistantMessage('a2', 'Done.'),
      ],
      targetType: 'browseros',
    })
    const list = await store.list()
    expect(list[0]?.lastUserMessage).toBe('use the EU account')

    await store.save({
      id: CONVERSATION_ID,
      messages: [
        userMessage('u2', `near the beach\n\n${GOAL_CONTINUE_MESSAGE}`),
        assistantMessage('a3', 'Found one.'),
      ],
      targetType: 'browseros',
    })
    const updated = await store.list()
    expect(updated[0]?.lastUserMessage).toBe('near the beach')
  })

  test('lastUserMessage reads the request a resume note carries', async () => {
    const store = createStore()
    // A first turn cut off before its first saved step: only the note
    // that resumed it holds what the user asked.
    await store.save({
      id: CONVERSATION_ID,
      messages: [
        {
          ...userMessage('n1', 'Roo restarted while you were working'),
          metadata: { runResumed: true, request: 'book a table' },
        },
        assistantMessage('a1', 'Booked.'),
      ],
      targetType: 'browseros',
    })

    const summaries = await store.list()
    expect(summaries[0].lastUserMessage).toBe('book a table')
  })

  test('save persists agent metadata for acp display copies', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'run this'), assistantMessage('a1', 'ok')],
      targetType: 'claude',
      agentId: 'agent-1',
    })
    // A later ACP turn overwrites with the full in-memory thread.
    await store.save({
      id: CONVERSATION_ID,
      messages: [
        userMessage('u1', 'run this'),
        assistantMessage('a1', 'ok'),
        userMessage('u2', 'next'),
      ],
      targetType: 'claude',
      agentId: 'agent-1',
    })

    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2'])
    expect(detail?.targetType).toBe('claude')
    expect(detail?.agentId).toBe('agent-1')
  })

  test('save preserves an explicit lastMessagedAt for imports', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'legacy')],
      targetType: 'browseros',
      lastMessagedAt: 12345,
    })

    const summaries = await store.list()
    expect(summaries[0]?.lastMessagedAt).toBe(12345)
  })

  test('insertIfAbsent inserts when absent and skips when present', async () => {
    const store = createStore()

    expect(
      await store.insertIfAbsent({
        id: CONVERSATION_ID,
        messages: [userMessage('u1', 'hi')],
        targetType: 'browseros',
      }),
    ).not.toBeNull()
    expect(
      await store.insertIfAbsent({
        id: CONVERSATION_ID,
        messages: [userMessage('u2', 'again')],
        targetType: 'browseros',
      }),
    ).toBeNull()

    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.messages.map((message) => message.id)).toEqual(['u1'])
  })

  test('pin records the target and survives later saves', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello')],
      targetType: 'browseros',
    })

    const pinned = await store.pin(CONVERSATION_ID, {
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
    })
    expect(pinned?.providerId).toBe('openai-1')
    expect(pinned?.modelId).toBe('gpt-5.5')
    expect(pinned?.pinnedAt).toBeNumber()

    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')],
      targetType: 'browseros',
    })
    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.providerId).toBe('openai-1')
    expect(detail?.modelId).toBe('gpt-5.5')

    const cleared = await store.pin(CONVERSATION_ID, null)
    expect(cleared?.providerId).toBeUndefined()
    expect(cleared?.modelId).toBeUndefined()
    expect(cleared?.pinnedAt).toBeUndefined()
    expect(
      await store.pin('00000000-0000-4000-8000-0000000000ff', {
        providerId: 'openai-1',
      }),
    ).toBeNull()
  })

  test('a model picked while a turn is running survives later saves', async () => {
    const store = createStore()
    const turn = {
      id: CONVERSATION_ID,
      targetType: 'claude' as const,
      agentId: 'c',
      modelId: 'opus',
      messages: [userMessage('u1', 'hello')],
    }
    await store.save(turn)
    await store.pin(CONVERSATION_ID, { modelId: 'sonnet' })
    await store.save({
      ...turn,
      messages: [...turn.messages, assistantMessage('a1', 'hi')],
    })
    expect((await store.get(CONVERSATION_ID))?.modelId).toBe('sonnet')

    await store.pin(CONVERSATION_ID, null)
    await store.save({
      ...turn,
      messages: [
        ...turn.messages,
        assistantMessage('a1', 'hi'),
        userMessage('u2', 'more'),
      ],
    })
    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.modelId).toBeUndefined()
    expect(detail?.pinnedAt).toBeUndefined()
  })

  test('a model picked for an agent does not change a provider chat', async () => {
    const store = createStore()
    const turn = {
      id: CONVERSATION_ID,
      targetType: 'browseros' as const,
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
      messages: [userMessage('u1', 'hello')],
    }
    const own = { providerId: 'openai-1', modelId: 'gpt-5.5' }
    await store.save(turn)
    // The user looks at an agent, picks its model or its default, goes back.
    for (const pick of [{ modelId: 'opus' }, null]) {
      expect(await store.pin(CONVERSATION_ID, pick)).toMatchObject(own)
      expect(await store.get(CONVERSATION_ID)).toMatchObject(own)
      expect(await store.save(turn)).toMatchObject(own)
    }

    // A pick with a provider is one for this chat, and still wins.
    const other = { providerId: 'openai-2', modelId: 'gpt-6' }
    await store.pin(CONVERSATION_ID, other)
    expect(await store.save(turn)).toMatchObject(other)
    // Once cleared, the chat follows the turn again.
    await store.pin(CONVERSATION_ID, null)
    expect(await store.save(turn)).toMatchObject(own)
  })

  test('a saved target from an older version is not mistaken for a pin', async () => {
    const store = createStore()
    const chat = {
      id: CONVERSATION_ID,
      targetType: 'browseros' as const,
      messages: [userMessage('u1', 'hello')],
    }
    await store.save({
      ...chat,
      providerId: 'old-provider',
      modelId: 'old-model',
    })
    getDb().run('UPDATE conversations SET pinned_at = 123')
    expect((await store.list())[0]?.pinnedAt).toBeUndefined()
    const updated = await store.save({
      ...chat,
      messages: [...chat.messages, assistantMessage('a1', 'hi')],
      providerId: 'new-provider',
      modelId: 'new-model',
    })
    expect(updated.providerId).toBe('new-provider')
    expect(updated.modelId).toBe('new-model')
    expect(updated.pinnedAt).toBeUndefined()
  })

  test('drops a provider and model when the conversation moves to an agent', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello')],
      targetType: 'browseros',
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
    })

    const moved = await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')],
      targetType: 'claude',
      agentId: 'claude-1',
    })
    expect(moved).toMatchObject({ targetType: 'claude', agentId: 'claude-1' })
    expect(moved.providerId).toBeUndefined()
    expect(moved.modelId).toBeUndefined()
    expect(moved.pinnedAt).toBeUndefined()
    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.providerId).toBeUndefined()
    expect(detail?.modelId).toBeUndefined()
  })

  test('keeps a model when the target stays the same', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello')],
      targetType: 'browseros',
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
    })
    const sameProvider = await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')],
      targetType: 'browseros',
    })
    expect(sameProvider.providerId).toBe('openai-1')
    expect(sameProvider.modelId).toBe('gpt-5.5')

    await store.save({
      id: idFor(2),
      messages: [userMessage('u1', 'hello')],
      targetType: 'claude',
      agentId: 'claude-1',
      modelId: 'claude-opus-4-1',
    })
    const sameAgent = await store.save({
      id: idFor(2),
      messages: [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')],
      targetType: 'claude',
      agentId: 'claude-1',
    })
    expect(sameAgent.providerId).toBeUndefined()
    expect(sameAgent.modelId).toBe('claude-opus-4-1')
  })

  test('ignores a browser provider and model left on an agent row', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello')],
      targetType: 'browseros',
      providerId: 'openai-1',
      modelId: 'gpt-5.5',
    })
    getDb().run(
      "UPDATE conversations SET target_type = 'claude', agent_id = 'claude-1'",
    )

    const detail = await store.get(CONVERSATION_ID)
    expect(detail?.providerId).toBeUndefined()
    expect(detail?.modelId).toBeUndefined()
    const [summary] = await store.list()
    expect(summary?.providerId).toBeUndefined()
    expect(summary?.modelId).toBeUndefined()
    const saved = await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')],
      targetType: 'claude',
      agentId: 'claude-1',
    })
    expect(saved.modelId).toBeUndefined()
  })

  test('keeps the access mode picked for each conversation', async () => {
    const store = createStore()
    const save = (id: string, accessMode?: 'auto' | 'manual') =>
      store.save({
        id,
        messages: [userMessage('u1', 'hello'), assistantMessage('a1', 'hi')],
        targetType: 'browseros',
        accessMode,
      })
    await save(idFor(1), 'manual')
    await save(idFor(2), 'auto')
    // A save that does not know the mode leaves it alone.
    await save(idFor(1))

    expect(await store.getAccessMode(idFor(1))).toBe('manual')
    expect((await store.get(idFor(1)))?.accessMode).toBe('manual')
    expect(await store.setAccessMode(idFor(1), 'full')).toBe(true)
    expect(await store.getAccessMode(idFor(1))).toBe('full')
    expect(await store.getAccessMode(idFor(2))).toBe('auto')

    const fork = await store.fork({
      sourceId: idFor(2),
      messageId: 'a1',
      mode: 'through',
      newId: idFor(3),
    })
    expect(fork.ok).toBe(true)
    expect(await store.getAccessMode(idFor(3))).toBe('auto')
  })

  test('has no access mode for an older, damaged or unknown conversation', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello')],
      targetType: 'browseros',
    })
    expect(await store.getAccessMode(CONVERSATION_ID)).toBeNull()

    getDb().run("UPDATE conversations SET access_mode = 'everything'")
    expect(await store.getAccessMode(CONVERSATION_ID)).toBeNull()
    expect((await store.get(CONVERSATION_ID))?.accessMode).toBeUndefined()

    expect(await store.getAccessMode(idFor(9))).toBeUndefined()
    expect(await store.setAccessMode(idFor(9), 'auto')).toBe(false)
  })

  test('delete removes the record', async () => {
    const store = createStore()
    await store.save({
      id: CONVERSATION_ID,
      messages: [userMessage('u1', 'hello')],
      targetType: 'browseros',
    })

    expect(await store.delete(CONVERSATION_ID)).toBe(true)
    expect(await store.delete(CONVERSATION_ID)).toBe(false)
    expect(await store.get(CONVERSATION_ID)).toBeNull()
  })

  test('history survives closing and reopening the database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-conversations-durable-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'db', 'roo.sqlite')
    const messages = [userMessage('u1', 'persist me')]

    const first = initializeDb({ dbPath })
    await new DbConversationStore({ db: first.db }).save({
      id: CONVERSATION_ID,
      messages,
      targetType: 'browseros',
    })
    closeDb()

    const reopened = initializeDb({ dbPath })
    const detail = await new DbConversationStore({ db: reopened.db }).get(
      CONVERSATION_ID,
    )
    expect(detail?.messages).toEqual(messages)
  })

  function createStore(): DbConversationStore {
    const dir = mkdtempSync(join(tmpdir(), 'roo-conversations-test-'))
    tempDirs.push(dir)
    const handle = initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
    return new DbConversationStore({ db: handle.db })
  }
})

const CONVERSATION_ID = '00000000-0000-4000-8000-000000000001'

function idFor(n: number): string {
  return `00000000-0000-4000-8000-00000000000${n}`
}

function userMessage(id: string, text: string): UIMessage {
  return { id, role: 'user', parts: [{ type: 'text', text }] }
}

function assistantMessage(id: string, text: string): UIMessage {
  return { id, role: 'assistant', parts: [{ type: 'text', text }] }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
