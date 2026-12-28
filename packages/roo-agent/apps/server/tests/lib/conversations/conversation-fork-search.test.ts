import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UIMessage } from 'ai'
import { sql } from 'drizzle-orm'
import * as conversationSearch from '../../../src/lib/conversations/conversation-search'
import {
  extractMessageText,
  searchConversationMessages,
  tokenizeSearchQuery,
} from '../../../src/lib/conversations/conversation-search'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { closeDb, initializeDb } from '../../../src/lib/db'

const SOURCE_ID = '00000000-0000-4000-8000-000000000001'
const OTHER_ID = '00000000-0000-4000-8000-000000000002'
const FORK_ID = '00000000-0000-4000-8000-0000000000f1'

describe('DbConversationStore fork', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  test('copies the prefix through a message and records lineage', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'claude',
      agentId: 'agent-1',
      modelId: 'model-a',
    })

    const result = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'a1',
      mode: 'through',
      newId: FORK_ID,
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.conversation.messages.map((m) => m.id)).toEqual(['u1', 'a1'])

    const fork = await store.get(FORK_ID)
    expect(fork?.forkedFromConversationId).toBe(SOURCE_ID)
    expect(fork?.forkedFromMessageId).toBe('a1')
    expect(fork?.agentId).toBe('agent-1')
    expect(fork?.modelId).toBe('model-a')
    expect(fork?.lastUserMessage).toBe('find flights to Lisbon')

    // The source is unchanged.
    expect((await store.get(SOURCE_ID))?.messages).toHaveLength(4)
    expect(
      (await store.get(SOURCE_ID))?.forkedFromConversationId,
    ).toBeUndefined()
  })

  test('branches from the right reply in a chat saved without reply ids', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread().map((message) =>
        message.role === 'assistant' ? { ...message, id: '' } : message,
      ),
      targetType: 'browseros',
    })

    const ids = (await store.get(SOURCE_ID))?.messages.map((m) => m.id) ?? []
    expect(ids).not.toContain('')
    expect(new Set(ids).size).toBe(4)
    const [hit] = await store.search('booked', 5)
    expect(hit?.messageId).toBe(ids[3] ?? '')

    const opened = await store.fork({
      sourceId: SOURCE_ID,
      messageId: ids[3] ?? '',
      mode: 'through',
    })
    if (!opened.ok) throw new Error(opened.reason)
    expect(opened.conversation.messages).toHaveLength(4)

    const live = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'client-id',
      mode: 'through',
      hint: {
        role: 'assistant',
        text: extractMessageText(thread()[3] as UIMessage),
        occurrence: 1,
      },
    })
    if (!live.ok) throw new Error(live.reason)
    expect(live.conversation.messages).toHaveLength(4)
  })

  test('matches a fork hint that keeps a decomposed accent', async () => {
    const store = createStore(tempDirs)
    const text = 'Cafe\u0301 in Paris'
    await store.save({
      id: SOURCE_ID,
      messages: [user('u1', text)],
      targetType: 'browseros',
    })
    const result = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'client-id',
      mode: 'through',
      hint: { role: 'user', text, occurrence: 0 },
    })
    if (!result.ok) throw new Error(result.reason)
    expect(result.conversation.messages[0]?.id).toBe('u1')
  })

  test('branches after the last reply of a run the panel shows as one', async () => {
    const store = createStore(tempDirs)
    const long = 'step '.repeat(1_000).trim()
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('u1', 'go'),
        assistant('a1', 'first  pass'),
        user('u2', 'Continue'),
        assistant('a2', long),
        user('u3', 'Continue'),
        assistant('a3', 'all done'),
        user('u4', 'thanks'),
        assistant('a4', 'welcome'),
      ],
      targetType: 'claude',
    })
    const lastKept = async (text: string, length?: number) => {
      const fork = await store.fork({
        sourceId: SOURCE_ID,
        messageId: 'a1',
        mode: 'through',
        hint: { role: 'assistant', text, occurrence: 0, length },
      })
      return fork.ok ? fork.conversation.messages.at(-1)?.id : fork.reason
    }
    const whole = `first pass ${long} all done`
    const prefix = whole.slice(0, 2_000)

    expect(await lastKept(prefix, whole.length)).toBe('a3')
    // Opened again, each reply is shown on its own.
    expect(await lastKept('first pass')).toBe('a1')
    // Stopped in the second turn, just before its last words were shown.
    expect(await lastKept(prefix, whole.length - 20)).toBe('a2')
    // A reply that is not saved in full yet, and a text that is not there.
    expect(await lastKept(prefix, 100_000)).toBe('message_not_found')
    expect(await lastKept('first pass, then more')).toBe('message_not_found')
  })

  test('before-mode stops ahead of the edited message, even the first one', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'browseros',
    })

    const edited = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'u2',
      mode: 'before',
    })
    if (!edited.ok) throw new Error(edited.reason)
    expect(edited.conversation.messages.map((m) => m.id)).toEqual(['u1', 'a1'])

    const empty = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'u1',
      mode: 'before',
    })
    if (!empty.ok) throw new Error(empty.reason)
    expect(empty.conversation.messages).toEqual([])
  })

  test('an empty fork stays out of the list until something is saved', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'browseros',
    })
    const result = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'u1',
      mode: 'before',
      newId: FORK_ID,
    })
    if (!result.ok) throw new Error(result.reason)
    expect(
      await store.list().then((rows) => rows.map((row) => row.id)),
    ).toEqual([SOURCE_ID])

    await store.save({
      id: FORK_ID,
      messages: [user('e1', 'edited first message'), assistant('e2', 'ok')],
      targetType: 'browseros',
    })
    const rows = await store.list()
    expect(rows.map((row) => row.id)).toContain(FORK_ID)
    expect((await store.get(FORK_ID))?.forkedFromConversationId).toBe(SOURCE_ID)
  })

  test('lineage survives later saves of the fork', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'browseros',
    })
    await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'u1',
      mode: 'through',
      newId: FORK_ID,
    })
    await store.save({
      id: FORK_ID,
      messages: [...thread().slice(0, 1), assistant('b1', 'a new answer')],
      targetType: 'browseros',
    })
    const fork = await store.get(FORK_ID)
    expect(fork?.forkedFromConversationId).toBe(SOURCE_ID)
    expect(fork?.forkedFromMessageId).toBe('u1')
    expect(fork?.messages.map((m) => m.id)).toEqual(['u1', 'b1'])
  })

  test('re-finds a message the client knows by a different id', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('s1', 'again'),
        assistant('s2', 'ok'),
        user('s3', 'again'),
        assistant('s4', 'done'),
      ],
      targetType: 'browseros',
    })

    const second = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'client-id',
      mode: 'before',
      hint: { role: 'user', text: ' again ', occurrence: 1 },
    })
    if (!second.ok) throw new Error(second.reason)
    expect(second.conversation.forkedFromMessageId).toBe('s3')
    expect(second.conversation.messages.map((m) => m.id)).toEqual(['s1', 's2'])

    // Text that does not match exactly is refused, never guessed.
    expect(
      await store.fork({
        sourceId: SOURCE_ID,
        messageId: 'client-id',
        mode: 'through',
        hint: { role: 'assistant', text: 'do', occurrence: 1 },
      }),
    ).toEqual({ ok: false, reason: 'message_not_found' })
  })

  test('re-finds a long message from a bounded prefix and its length', async () => {
    const store = createStore(tempDirs)
    const long = `${'step '.repeat(30_000)}done`
    const normalized = long.replace(/\s+/g, ' ').trim()
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('s1', long),
        assistant('s2', 'ok'),
        user('s3', `${long} and more`),
      ],
      targetType: 'browseros',
    })

    const prefix = normalized.slice(0, 2_000)
    const found = await store.fork({
      sourceId: SOURCE_ID,
      messageId: 'client-id',
      mode: 'through',
      hint: {
        role: 'user',
        text: prefix,
        occurrence: 0,
        length: normalized.length,
      },
    })
    if (!found.ok) throw new Error(found.reason)
    // s3 shares the prefix but not the length.
    expect(found.conversation.forkedFromMessageId).toBe('s1')

    expect(
      await store.fork({
        sourceId: SOURCE_ID,
        messageId: 'client-id',
        mode: 'through',
        hint: { role: 'user', text: prefix, occurrence: 0, length: 5 },
      }),
    ).toEqual({ ok: false, reason: 'message_not_found' })
  })

  test('reports an unknown source or anchor', async () => {
    const store = createStore(tempDirs)
    expect(
      await store.fork({
        sourceId: SOURCE_ID,
        messageId: 'u1',
        mode: 'through',
      }),
    ).toEqual({ ok: false, reason: 'source_not_found' })
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'browseros',
    })
    expect(
      await store.fork({
        sourceId: SOURCE_ID,
        messageId: 'zz',
        mode: 'through',
      }),
    ).toEqual({ ok: false, reason: 'message_not_found' })
  })

  test('search finds message text, not JSON keys or tool payloads', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'browseros',
    })
    await store.save({
      id: OTHER_ID,
      messages: [
        user('x1', 'what is the weather'),
        {
          id: 'x2',
          role: 'assistant',
          parts: [
            {
              type: 'tool-navigate',
              toolCallId: 't1',
              state: 'output-available',
              input: { url: 'https://lisbon.example' },
              output: 'Lisbon',
            },
            { type: 'text', text: 'It is sunny.' },
          ],
        } as UIMessage,
      ],
      targetType: 'browseros',
    })

    const hits = await store.search('lisbon', 10)
    expect(hits.map((hit) => [hit.conversationId, hit.messageId])).toEqual([
      [SOURCE_ID, 'u1'],
      [SOURCE_ID, 'a1'],
    ])
    expect(hits[0]?.snippet).toContain('Lisbon')
    expect(hits[0]?.title).toBe('find flights to Lisbon')

    // A JSON key present in every row matches nothing human-readable.
    expect(await store.search('parts', 10)).toEqual([])
    expect(await store.search('   ', 10)).toEqual([])
    // LIKE wildcards in the query are literals, not "match everything".
    expect(await store.search('%', 10)).toEqual([])
  })

  test('search finds an old chat behind many newer partial matches', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [user('u1', 'Find the user guide for the lisbon hotel')],
      targetType: 'browseros',
      lastMessagedAt: 1,
    })
    for (let index = 0; index < 200; index += 1) {
      await store.save({
        id: `newer-${index}`,
        messages: [user('n1', `the weather ${index}`)],
        targetType: 'browseros',
        lastMessagedAt: 100 + index,
      })
    }

    // Every stored chat holds "role":"user", so 'user' alone matches them all.
    for (const query of ['the lisbon hotel', 'user guide', 'user']) {
      const [hit] = await store.search(query, 30)
      expect(hit?.conversationId).toBe(SOURCE_ID)
    }
  })

  test('searches the last words of a long question', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [user('u1', 'Reservation at Zephyrine')],
      targetType: 'browseros',
    })
    const hits = await store.search(
      'what was the name of that small restaurant called zephyrine',
      30,
    )
    expect(hits.map((hit) => hit.messageId)).toEqual(['u1'])
  })

  test('keeps other work running while searching a large history', async () => {
    const store = createStore(tempDirs)
    const filler = 'tool output '.repeat(5000)
    for (let index = 0; index < 200; index += 1) {
      await store.save({
        id: `large-${index}`,
        messages: [assistant(`a${index}`, `${filler} needle ${filler}`)],
        targetType: 'browseros',
      })
    }
    let ticks = 0
    let running = true
    const timer = setInterval(() => {
      if (running) ticks += 1
    }, 5)
    try {
      const hits = await store.search('needle', 5)
      expect(hits).toHaveLength(5)
    } finally {
      running = false
      clearInterval(timer)
    }
    // Other timers got a turn while the search was still going.
    expect(ticks).toBeGreaterThan(0)
  })

  test('opens only the chats that may hold the words', async () => {
    const opened = spyOn(conversationSearch, 'searchConversationMessages')
    try {
      const store = createStore(tempDirs)
      const texts = [
        'a long talk about travel, hotels and prices',
        'Škoda in Prague',
        'S\u030ckoda, saved with a separate accent',
        'notes about C++ and 🎉',
        'plan B',
      ]
      for (const [index, text] of texts.entries()) {
        await store.save({
          id: `00000000-0000-4000-8000-00000000010${index}`,
          messages: [user('m1', text)],
          targetType: 'browseros',
        })
      }
      const search = async (query: string) => {
        opened.mockClear()
        const hits = await store.search(query, 10)
        return [hits.length, opened.mock.calls.length]
      }
      // The second number may count the chat with the separate accent too.
      expect(await search('zebra')).toEqual([0, 1])
      expect(await search('skoda')).toEqual([2, 2])
      expect(await search('C++')).toEqual([1, 2])
      expect(await search('🎉')).toEqual([1, 2])
      expect(await search('hotels')).toEqual([1, 2])
    } finally {
      opened.mockRestore()
    }
  })

  test('search skips a damaged chat and still finds the others', async () => {
    const { store, db } = createStoreWithDb(tempDirs)
    for (const id of [SOURCE_ID, OTHER_ID]) {
      await store.save({ id, messages: thread(), targetType: 'browseros' })
    }
    db.run(
      sql`UPDATE conversations SET messages = '[{"text":"Lisbon' WHERE id = ${OTHER_ID}`,
    )

    const hits = await store.search('lisbon', 10)
    expect(hits.map((hit) => hit.conversationId)).toEqual([
      SOURCE_ID,
      SOURCE_ID,
    ])
  })

  test('history search reads the title and every user message, not replies', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: thread(),
      targetType: 'browseros',
      lastMessagedAt: 10,
    })
    await store.save({
      id: OTHER_ID,
      messages: [
        user('u1', 'Café menu'),
        assistant('a1', 'Lisbon hotels are nice'),
      ],
      targetType: 'browseros',
      lastMessagedAt: 20,
    })
    const ids = async (query: string) =>
      (await store.searchHistory(query)).map((item) => item.id)

    expect(await ids('lisbon')).toEqual([SOURCE_ID])
    expect(await ids('book the cheapest')).toEqual([SOURCE_ID])
    expect(await ids('cafe')).toEqual([OTHER_ID])
    expect(await ids('thanks')).toEqual([])
  })

  test('history search finds every typed word in any order and in any user message', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('u1', 'Lisbon hotels'),
        assistant('a1', 'Try the Alfama'),
        user('u2', 'only with a pool'),
        assistant('a2', 'Here are three'),
        user('u3', 'thanks'),
      ],
      targetType: 'browseros',
    })
    const found = async (query: string) =>
      (await store.searchHistory(query)).length === 1

    expect(await found('hotels lisbon')).toBe(true)
    expect(await found('pool  LISBON')).toBe(true)
    expect(await found('thanks hotels')).toBe(true)
    // One word that is missing, or only in a reply, is one too many.
    expect(await found('hotels madrid')).toBe(false)
    expect(await found('hotels alfama')).toBe(false)
  })

  test('history search still finds a damaged chat by the title it is listed under', async () => {
    const { store, db } = createStoreWithDb(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [user('u1', 'Lisbon hotels')],
      targetType: 'browseros',
    })
    db.run(sql`UPDATE conversations SET messages = '[{"text":"Lis'`)

    expect(
      (await store.searchHistory('lisbon')).map((item) => item.id),
    ).toEqual([SOURCE_ID])
  })

  test('history search finds a half-typed Korean syllable in the title and other messages', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [user('u1', '한국 여행'), user('u2', '부산 맛집')],
      targetType: 'browseros',
    })
    for (const query of ['마', '하', '한구']) {
      expect((await store.searchHistory(query)).map((item) => item.id)).toEqual(
        [SOURCE_ID],
      )
    }
    expect(await store.searchHistory('한규')).toEqual([])
  })
})

describe('DbConversationStore search beyond ASCII', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  test('finds words written with combining marks', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('u1', 'हिन्दी में मौसम बताओ'),
        user('u2', 'বাংলা খবর'),
        user('u3', 'مُحَمَّد'),
      ],
      targetType: 'browseros',
    })

    for (const [query, messageId] of [
      ['हिन्दी', 'u1'],
      ['বাংলা', 'u2'],
      ['مُحَمَّد', 'u3'],
    ]) {
      const hits = await store.search(query as string, 10)
      expect(hits.map((hit) => hit.messageId)).toEqual([messageId])
    }
  })

  test('finds capitalised non-ASCII words typed in lower case', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('u1', 'Über den Wolken'),
        user('u2', 'Привет, мир'),
        user('u3', 'ÉCOLE NORMALE'),
      ],
      targetType: 'browseros',
    })

    for (const [query, messageId] of [
      ['über', 'u1'],
      ['привет', 'u2'],
      ['école', 'u3'],
    ]) {
      const hits = await store.search(query as string, 10)
      expect(hits.map((hit) => hit.messageId)).toEqual([messageId as string])
    }
  })

  test('finds words written with separate vowel signs', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [
        user('u1', 'मुझे दिल्ली की टिकट चाहिए'),
        user('u2', 'हिन्दी सीखना'),
        user('u3', 'நான் சென்னை போகிறேன்'),
        user('u4', 'ค้นหาที่พักในกรุงเทพ'),
      ],
      targetType: 'browseros',
    })

    for (const [query, messageId] of [
      ['दिल्ली', 'u1'],
      ['हिन्दी', 'u2'],
      ['சென்னை', 'u3'],
      ['ที่พัก', 'u4'],
    ]) {
      const hits = await store.search(query as string, 10)
      expect(hits.map((hit) => hit.messageId)).toEqual([messageId as string])
    }
  })
})

describe('DbConversationStore search with combining marks', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  test('finds Hindi and Arabic words typed as written', async () => {
    const store = createStore(tempDirs)
    await store.save({
      id: SOURCE_ID,
      messages: [user('u1', 'मुझे हिन्दी में मौसम बताओ'), user('u2', 'مُحَمَّد يكتب')],
      targetType: 'browseros',
    })
    const hindi = await store.search('हिन्दी', 10)
    expect(hindi.map((hit) => hit.messageId)).toEqual(['u1'])
    const weather = await store.search('मौसम', 10)
    expect(weather.map((hit) => hit.messageId)).toEqual(['u1'])
    const [start, end] = weather[0]?.highlights[0] ?? [0, 0]
    expect(weather[0]?.snippet.slice(start, end)).toBe('मौसम')
    const arabic = await store.search('مُحَمَّد', 10)
    expect(arabic.map((hit) => hit.messageId)).toEqual(['u2'])
  })
})

describe('messages of an older version', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  test('stay in the chat, its list and its search', async () => {
    const store = createStore(tempDirs)
    for (const parts of [undefined, null, 'old', [null], [{ text: 'old' }]]) {
      const old = (id: string, role: string) => ({
        id,
        role,
        content: 'old words',
        ...(parts !== undefined && { parts }),
      })
      const messages = [
        old('old-user', 'user'),
        old('old-reply', 'assistant'),
        ...thread(),
        old('last-user', 'user'),
      ] as UIMessage[]
      await store.save({ id: SOURCE_ID, messages, targetType: 'browseros' })
      expect((await store.get(SOURCE_ID))?.messages).toEqual(messages)
      expect((await store.list()).map((each) => each.id)).toEqual([SOURCE_ID])
      const hits = await store.search('lisbon', 10)
      expect(hits.map((hit) => hit.messageId)).toContain('u1')
      await store.delete(SOURCE_ID)
    }
  })
})

describe('conversation search scoring', () => {
  test('tokenizes to unique lowercase words', () => {
    expect(tokenizeSearchQuery('  Hello, hello WORLD!  a ')).toEqual([
      'hello',
      'world',
    ])
    expect(tokenizeSearchQuery('x')).toEqual(['x'])
    expect(
      tokenizeSearchQuery(
        'what was the name of that small restaurant called zephyrine',
      ),
    ).toContain('zephyrine')
  })

  test('extracts only text parts', () => {
    expect(
      extractMessageText({
        id: 'm',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'hidden' },
          { type: 'text', text: 'one\n\n two' },
        ],
      }),
    ).toBe('one two')
  })

  test('ranks full coverage and exact phrases above partial matches', () => {
    const hits = searchConversationMessages(
      [
        {
          id: 'c1',
          updatedAt: 1,
          lastMessagedAt: 1,
          messages: [
            user('m1', 'quarterly report draft'),
            user('m2', 'the report is late, report it, report everything'),
            user('m3', 'draft quarterly numbers for the report'),
          ],
        },
      ],
      'quarterly report',
      10,
    )
    expect(hits.map((hit) => hit.messageId)).toEqual(['m1', 'm3', 'm2'])
  })

  test('finds accented and Turkish words typed without accents', async () => {
    const direct = searchConversationMessages(
      [
        {
          id: 'c1',
          updatedAt: 1,
          lastMessagedAt: 1,
          messages: [
            user('m1', 'İstanbul otelleri'),
            user('m2', 'the café menu'),
          ],
        },
      ],
      'istanbul',
      10,
    )
    expect(direct.map((hit) => hit.messageId)).toEqual(['m1'])
    expect(
      searchConversationMessages(
        [
          {
            id: 'c1',
            updatedAt: 1,
            lastMessagedAt: 1,
            messages: [user('m2', 'the café menu')],
          },
        ],
        'cafe',
        10,
      ).map((hit) => hit.messageId),
    ).toEqual(['m2'])

    const tempDirs: string[] = []
    try {
      const store = createStore(tempDirs)
      await store.save({
        id: SOURCE_ID,
        messages: [
          user('m1', 'İstanbul otelleri'),
          user('m2', 'the café menu'),
          user('m3', 'Škoda in Prague'),
          user('m4', 'Dvořák in Prague'),
        ],
        targetType: 'browseros',
      })
      expect(
        (await store.search('istanbul', 10)).map((h) => h.messageId),
      ).toEqual(['m1'])
      expect((await store.search('cafe', 10)).map((h) => h.messageId)).toEqual([
        'm2',
      ])
      expect((await store.search('skoda', 10)).map((h) => h.messageId)).toEqual(
        ['m3'],
      )
      expect(
        (await store.search('dvorak', 10)).map((h) => h.messageId),
      ).toEqual(['m4'])
      expect(
        (await store.search('İstanbul', 10)).map((h) => h.messageId),
      ).toEqual(['m1'])
    } finally {
      closeDb()
      await Promise.all(
        tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
      )
    }
  })

  test('the pre-filter lets through every spelling the search finds', () => {
    const missed: string[] = []
    const codes = [
      ...Array.from({ length: 0x1fbf }, (_, index) => 0x41 + index),
      // Beyond U+FFFF: Deseret, Todhri, Adlam, a compatibility ideograph.
      ...[0x10400, 0x105c9, 0x105e4, 0x1e900, 0x2f800],
    ]
    for (const code of codes) {
      const char = String.fromCodePoint(code)
      const forms = [
        char,
        char.toLowerCase(),
        char.toUpperCase(),
        char.normalize('NFD'),
        char.normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
      ]
      for (const query of forms) {
        const terms = tokenizeSearchQuery(query)
        if (terms.length === 0) continue
        const mayMatch = conversationSearch.searchPrefilter(terms)
        for (const text of forms) {
          const chat = {
            id: 'c1',
            updatedAt: 1,
            lastMessagedAt: 1,
            messages: [user('m1', text)],
          }
          const hits = searchConversationMessages([chat], query, 1)
          if (hits.length > 0 && !mayMatch.test(JSON.stringify(text))) {
            missed.push(`${query} in ${text}`)
          }
        }
      }
    }
    expect(missed).toEqual([])
  })

  test('keeps symbols and emoji in search terms', async () => {
    expect(tokenizeSearchQuery('C++')).toEqual(['c++'])
    expect(tokenizeSearchQuery('🎉')).toEqual(['🎉'])

    const tempDirs: string[] = []
    try {
      const store = createStore(tempDirs)
      await store.save({
        id: SOURCE_ID,
        messages: [
          user('m1', 'party 🎉 tonight'),
          user('m2', 'Learn C++ basics'),
          user('m3', 'vitamin C dosage'),
          user('m4', 'the café menu'),
        ],
        targetType: 'browseros',
      })
      expect(
        (await store.search('🎉', 10)).map((hit) => hit.messageId),
      ).toEqual(['m1'])
      expect(
        (await store.search('C++', 10)).map((hit) => hit.messageId),
      ).toEqual(['m2'])
    } finally {
      closeDb()
      await Promise.all(
        tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
      )
    }
  })

  test('does not search Roo internal notes but does search their stored request', () => {
    const note = (id: string, text: string, metadata: object): UIMessage => ({
      id,
      role: 'user',
      parts: [{ type: 'text', text }],
      metadata,
    })
    const messages = [
      user('u1', 'hello'),
      note('r1', '[Roo restarted while you were working: purchase book it]', {
        runResumed: true,
      }),
      note(
        'r2',
        '[Roo restarted while you were working: book a table at Noma]',
        { runResumed: true, request: 'book a table at Noma' },
      ),
      note('t1', 'Continue the interrupted task', { turnContinued: true }),
    ]
    const search = (query: string) =>
      searchConversationMessages(
        [{ id: 'c1', updatedAt: 1, lastMessagedAt: 1, messages }],
        query,
        10,
      )

    expect(search('purchase')).toEqual([])
    expect(search('interrupted')).toEqual([])
    expect(search('continued')).toEqual([])
    const [hit] = search('noma')
    expect(hit?.messageId).toBe('r2')
    const [titled] = searchConversationMessages(
      [
        {
          id: 'c2',
          updatedAt: 1,
          lastMessagedAt: 1,
          messages: messages.slice(2, 3),
        },
      ],
      'noma',
      10,
    )
    expect(titled?.title).toBe('book a table at Noma')
  })

  test('keeps one-character words when a query has only those', () => {
    expect(tokenizeSearchQuery('B C')).toEqual(['b', 'c'])
    expect(tokenizeSearchQuery('猫 狗')).toEqual(['猫', '狗'])
    for (const [text, query] of [
      ['plan B or C', 'B C'],
      ['我想要 猫 狗 图片', '猫 狗'],
      ['compare C++ and C#', 'C++ C#'],
    ]) {
      const hits = searchConversationMessages(
        [
          {
            id: 'c1',
            updatedAt: 1,
            lastMessagedAt: 1,
            messages: [user('m1', text)],
          },
        ],
        query,
        10,
      )
      expect(hits.map((hit) => hit.messageId)).toEqual(['m1'])
    }
  })

  test('treats composed and decomposed accents as the same', async () => {
    const tempDirs: string[] = []
    try {
      const store = createStore(tempDirs)
      await store.save({
        id: SOURCE_ID,
        messages: [
          user('nfd', 'Cafe\u0301 in Paris'),
          user('nfc', 'Caf\u00e9 in Paris'),
        ],
        targetType: 'browseros',
      })
      expect(
        (await store.search('caf\u00e9', 10))
          .map((hit) => hit.messageId)
          .sort(),
      ).toEqual(['nfc', 'nfd'])
      expect(
        (await store.search('cafe\u0301', 10))
          .map((hit) => hit.messageId)
          .sort(),
      ).toEqual(['nfc', 'nfd'])
    } finally {
      closeDb()
      await Promise.all(
        tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
      )
    }
  })

  test('hides Roo restart notes from results and titles but finds their request', async () => {
    const tempDirs: string[] = []
    try {
      const store = createStore(tempDirs)
      const note: UIMessage = {
        id: 'r1',
        role: 'user',
        parts: [
          {
            type: 'text',
            text: '[Roo restarted while you were working, so your previous turn was interrupted. The request you were working on: purchase a ticket]',
          },
        ],
        metadata: { runResumed: true, request: 'book a table at Noma' },
      }
      await store.save({
        id: SOURCE_ID,
        messages: [note],
        targetType: 'browseros',
      })
      expect(await store.search('purchase', 5)).toEqual([])
      expect(await store.search('interrupted', 5)).toEqual([])
      const [hit] = await store.search('noma', 5)
      expect(hit).toMatchObject({
        messageId: 'r1',
        role: 'user',
        title: 'book a table at Noma',
      })
      expect((await store.list())[0]?.lastUserMessage).toBe(
        'book a table at Noma',
      )
    } finally {
      closeDb()
      await Promise.all(
        tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
      )
    }
  })

  test('cuts titles and snippets without splitting an emoji', async () => {
    const tempDirs: string[] = []
    try {
      const store = createStore(tempDirs)
      const longName = `${'a'.repeat(199)}🎉`
      await store.save({
        id: SOURCE_ID,
        messages: [user('u1', longName)],
        targetType: 'browseros',
      })
      const listed = (await store.list())[0]
      expect(listed?.lastUserMessage).toBe('a'.repeat(199))
      expect(listed?.lastUserMessage?.isWellFormed()).toBe(true)

      const emojiMessage = `x${'🎉'.repeat(200)}needle${'🎉'.repeat(200)}`
      await store.save({
        id: OTHER_ID,
        messages: [user('u2', emojiMessage)],
        targetType: 'browseros',
      })
      const [hit] = await store.search('needle', 5)
      expect(hit?.title?.isWellFormed()).toBe(true)
      expect(hit?.snippet.isWellFormed()).toBe(true)
    } finally {
      closeDb()
      await Promise.all(
        tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
      )
    }
  })

  test('cuts a snippet around the match with highlight ranges', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(20)
    const [hit] = searchConversationMessages(
      [
        {
          id: 'c1',
          updatedAt: 1,
          lastMessagedAt: 1,
          messages: [user('m1', `${filler}the Needle is here ${filler}`)],
        },
      ],
      'needle',
      5,
    )
    if (!hit) throw new Error('no hit')
    expect(hit.snippet.startsWith('…')).toBe(true)
    expect(hit.snippet.endsWith('…')).toBe(true)
    expect(hit.snippet.length).toBeLessThan(200)
    const [start, end] = hit.highlights[0] ?? [0, 0]
    expect(hit.snippet.slice(start, end)).toBe('Needle')
  })

  test('caps hits per conversation and breaks ties by recency', () => {
    const many = Array.from({ length: 6 }, (_, index) =>
      user(`m${index}`, 'alpha'),
    )
    const hits = searchConversationMessages(
      [
        { id: 'old', updatedAt: 1, lastMessagedAt: 1, messages: many },
        {
          id: 'new',
          updatedAt: 2,
          lastMessagedAt: 2,
          messages: [user('n1', 'alpha')],
        },
      ],
      'alpha',
      10,
    )
    expect(hits[0]?.conversationId).toBe('new')
    expect(hits.filter((hit) => hit.conversationId === 'old')).toHaveLength(3)
  })
})

function createStore(tempDirs: string[]): DbConversationStore {
  return createStoreWithDb(tempDirs).store
}

function createStoreWithDb(tempDirs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'roo-conversation-fork-'))
  tempDirs.push(dir)
  const handle = initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
  return {
    store: new DbConversationStore({ db: handle.db }),
    db: handle.db,
  }
}

function thread(): UIMessage[] {
  return [
    user('u1', 'find flights to Lisbon'),
    assistant('a1', 'Here are three flights to Lisbon.'),
    user('u2', 'book the cheapest'),
    assistant('a2', 'Booked.'),
  ]
}

function user(id: string, text: string): UIMessage {
  return { id, role: 'user', parts: [{ type: 'text', text }] }
}

function assistant(id: string, text: string): UIMessage {
  return { id, role: 'assistant', parts: [{ type: 'text', text }] }
}
