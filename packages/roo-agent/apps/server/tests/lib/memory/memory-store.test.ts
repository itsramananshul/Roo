import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { MemoryService } from '../../../src/lib/memory/memory-service'
import {
  buildFtsQuery,
  dbMemoryStore,
  type MemoryStore,
} from '../../../src/lib/memory/memory-store'

describe('memory store', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    // Windows keeps WAL files briefly busy after close; cleanup must not turn
    // a passing assertion into a failure.
    await Promise.all(
      tempDirs.map((dir) =>
        rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
    )
    tempDirs.length = 0
  })

  function useTempDb(): MemoryStore {
    const dir = mkdtempSync(join(tmpdir(), 'roo-memory-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    return dbMemoryStore
  }

  test('settings default to on and update independently', async () => {
    const store = useTempDb()
    expect(await store.getSettings()).toEqual({
      notesEnabled: true,
      historyEnabled: true,
    })

    expect(await store.updateSettings({ notesEnabled: false })).toEqual({
      notesEnabled: false,
      historyEnabled: true,
    })
    // A reopen must see the stored row, not the defaults.
    closeDb()
    const dir = tempDirs[tempDirs.length - 1]
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    expect(await dbMemoryStore.getSettings()).toEqual({
      notesEnabled: false,
      historyEnabled: true,
    })
    expect(
      await dbMemoryStore.updateSettings({ historyEnabled: false }),
    ).toEqual({ notesEnabled: false, historyEnabled: false })
  })

  test('round-trips notes and keeps provenance', async () => {
    const store = useTempDb()
    const created = await store.addNote({
      text: 'Ships on Fridays',
      kind: 'preference',
      conversationId: 'conversation-1',
    })

    expect(created.source).toBe('auto')
    expect(created.useCount).toBe(0)
    expect(created.pinned).toBe(false)
    expect(await store.getNote(created.id)).toEqual(created)

    const updated = await store.updateNote(created.id, {
      text: 'Ships on Thursdays',
      pinned: true,
    })
    expect(updated?.text).toBe('Ships on Thursdays')
    expect(updated?.pinned).toBe(true)

    expect(await store.deleteNote(created.id)).toBe(true)
    expect(await store.getNote(created.id)).toBeNull()
    expect(await store.deleteNote(created.id)).toBe(false)
  })

  test('searches notes with FTS and survives arbitrary punctuation', async () => {
    const store = useTempDb()
    await store.addNote({ text: 'Works on the GradIntel analytics project' })
    await store.addNote({ text: 'Prefers concise answers' })

    const matches = await store.listNotes({ query: 'gradintel analytics' })
    expect(matches).toHaveLength(1)
    expect(matches[0].text).toContain('GradIntel')

    // These would be MATCH syntax errors if the query were not tokenized.
    expect(await store.listNotes({ query: '"NEAR(' })).toEqual([])
    expect(await store.listNotes({ query: '!!!' })).toEqual([])
  })

  test('searches note prefixes, names that are stop words, and a blank query', async () => {
    const store = useTempDb()
    await store.addNote({ text: 'Will Smith is my manager' })
    await store.addNote({ text: 'Uses JavaScript daily' })
    await store.addNote({ text: 'Prefers aisle seats' })

    const texts = async (query: string) =>
      (await store.listNotes({ query })).map((note) => note.text)
    expect(await texts('manag')).toContain('Will Smith is my manager')
    expect(await texts('Java')).toContain('Uses JavaScript daily')
    expect(await texts('JavaSc')).toContain('Uses JavaScript daily')
    expect(await texts('Will')).toContain('Will Smith is my manager')
    expect(await texts('Smith')).toContain('Will Smith is my manager')
    expect(await texts('javascript')).toContain('Uses JavaScript daily')
    expect(await texts('   ')).toHaveLength(3)
    expect(await texts('')).toHaveLength(3)
  })

  test('recall brings in nothing for a message of only filler words', async () => {
    const store = useTempDb()
    await store.addNote({ text: 'Do the weekly report on Fridays' })
    await store.addNote({ text: 'Will Smith is my manager' })
    await store.upsertSummary({
      conversationId: 'conversation-old',
      summary: 'Asked how to do it on Windows.',
      topics: ['do it'],
    })

    for (const message of ['do it', 'Will you do that?', 'it', '   ', '']) {
      const recalled = await store.retrieve('conversation-1', message)
      expect({ message, ...recalled }).toEqual({
        message,
        notes: [],
        summaries: [],
      })
    }
    const recalled = await store.retrieve('conversation-1', 'do the report')
    expect(recalled.notes.map((note) => note.text)).toEqual([
      'Do the weekly report on Fridays',
    ])

    // The search box still finds what was typed.
    const typed = await store.listNotes({ query: 'will' })
    expect(typed.map((note) => note.text)).toEqual(['Will Smith is my manager'])
  })

  test('stores a repeated learned note only once', async () => {
    const store = useTempDb()
    const first = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'preference',
    })
    const second = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'preference',
    })
    const third = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'preference',
    })
    expect(new Set([first.id, second.id, third.id]).size).toBe(1)
    expect(await store.listNotes()).toHaveLength(1)
    const pinned = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'preference',
      pinned: true,
    })
    expect(pinned.id).toBe(first.id)
    expect(pinned.pinned).toBe(true)
    const again = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'preference',
    })
    expect(again.pinned).toBe(true)
    expect(await store.listNotes()).toHaveLength(1)

    const otherKind = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'fact',
    })
    const otherScope = await store.addNote({
      text: 'User prefers aisle seats',
      kind: 'preference',
      scope: 'github.com',
    })
    expect(otherKind.id).not.toBe(first.id)
    expect(otherScope.id).not.toBe(first.id)
    expect(await store.listNotes()).toHaveLength(3)
  })

  test('finds notes without accents and with the Turkish dotted I', async () => {
    const store = useTempDb()
    await store.addNote({ text: 'İstanbul otelleri' })
    await store.addNote({ text: 'the café menu' })
    const texts = async (query: string) =>
      (await store.listNotes({ query })).map((note) => note.text)

    expect(await texts('istanbul')).toContain('İstanbul otelleri')
    expect(await texts('cafe')).toContain('the café menu')
    expect(await texts('İstanbul')).toContain('İstanbul otelleri')
    expect(await texts('café')).toContain('the café menu')
  })

  test('finds Hindi and Arabic words with combining marks', async () => {
    const store = useTempDb()
    await store.addNote({ text: 'मुझे हिन्दी में मौसम बताओ' })
    await store.addNote({ text: 'مُحَمَّد يكتب' })
    expect(
      (await store.listNotes({ query: 'हिन्दी' })).map((n) => n.text),
    ).toEqual(['मुझे हिन्दी में मौसम बताओ'])
    expect(
      (await store.retrieve('c', 'हिन्दी')).notes.map((n) => n.text),
    ).toEqual(['मुझे हिन्दी में मौसम बताओ'])
    expect(
      (await store.listNotes({ query: 'مُحَمَّد' })).map((n) => n.text),
    ).toEqual(['مُحَمَّد يكتب'])
  })

  test('retrieve always includes pinned notes and respects both switches', async () => {
    const store = useTempDb()
    await store.addNote({ text: 'Lives in Pune', pinned: true })
    await store.addNote({ text: 'Uses Bun for TypeScript' })

    const match = await store.retrieve('conversation-1', 'typescript tooling')
    expect(match.notes.map((note) => note.text)).toEqual([
      'Lives in Pune',
      'Uses Bun for TypeScript',
    ])

    const pinnedOnly = await store.retrieve('conversation-1', 'unrelated')
    expect(pinnedOnly.notes.map((note) => note.text)).toEqual(['Lives in Pune'])

    await store.updateSettings({ notesEnabled: false })
    expect(
      (await store.retrieve('conversation-1', 'typescript')).notes,
    ).toEqual([])
  })

  test('redacts secrets in a summary and its topics before storing', async () => {
    const store = useTempDb()
    await store.upsertSummary({
      conversationId: 'conversation-1',
      summary: 'Changed the router password: hunter2zz',
      topics: ['password: hunter2zz'],
    })
    expect(await store.getSummary('conversation-1')).toMatchObject({
      summary: 'Changed the router password: [redacted]',
      topics: ['password: [redacted]'],
    })
  })

  test('keeps one searchable summary per conversation', async () => {
    const store = useTempDb()
    await store.upsertSummary({
      conversationId: 'conversation-1',
      summary: 'Discussed the Windows packaging milestone.',
      topics: ['packaging', 'windows'],
    })

    const history = await store.retrieve('conversation-2', 'windows packaging')
    expect(history.summaries).toHaveLength(1)
    expect(history.summaries[0].topics).toEqual(['packaging', 'windows'])

    await store.upsertSummary({
      conversationId: 'conversation-1',
      summary: 'Settled on an installer.',
      topics: ['installer'],
    })
    expect(await store.getSummary('conversation-1')).toMatchObject({
      summary: 'Settled on an installer.',
      topics: ['installer'],
    })
    expect(
      (await store.retrieve('conversation-2', 'windows')).summaries,
    ).toEqual([])

    await store.updateSettings({ historyEnabled: false })
    expect(
      (await store.retrieve('conversation-2', 'installer')).summaries,
    ).toEqual([])
  })

  test('does not return a conversation its own summary', async () => {
    const store = useTempDb()
    await store.upsertSummary({
      conversationId: 'conversation-c',
      summary: 'User compared flights to Lisbon on the 3rd.',
      topics: ['flights', 'lisbon'],
    })

    const own = await store.retrieve('conversation-c', 'flights to lisbon')
    expect(own.summaries).toEqual([])
    const other = await store.retrieve(
      'conversation-other',
      'flights to lisbon',
    )
    expect(other.summaries.map((s) => s.conversationId)).toEqual([
      'conversation-c',
    ])
  })

  test('finds Chinese and Japanese notes and summaries by substring', async () => {
    const store = useTempDb()
    await store.addNote({ text: '用户喜欢靠窗的座位' })
    await store.addNote({ text: 'ユーザーは東京に住んでいます' })
    await store.addNote({ text: 'Prefers aisle seats' })

    expect(
      (await store.listNotes({ query: '靠窗' })).map((note) => note.text),
    ).toEqual(['用户喜欢靠窗的座位'])
    expect(
      (await store.listNotes({ query: '座位' })).map((note) => note.text),
    ).toEqual(['用户喜欢靠窗的座位'])
    expect(
      (await store.listNotes({ query: '東京' })).map((note) => note.text),
    ).toEqual(['ユーザーは東京に住んでいます'])

    await store.addNote({ text: '서울역 근처 호텔을 좋아합니다' })
    await store.addNote({ text: 'ชอบโรงแรมใกล้สถานี' })
    expect(
      (await store.listNotes({ query: '서울' })).map((note) => note.text),
    ).toEqual(['서울역 근처 호텔을 좋아합니다'])
    expect(
      (await store.listNotes({ query: 'โรงแรม' })).map((note) => note.text),
    ).toEqual(['ชอบโรงแรมใกล้สถานี'])

    const chinese = await store.retrieve('conversation-1', '帮我订靠窗的座位')
    expect(chinese.notes.map((note) => note.text)).toContain(
      '用户喜欢靠窗的座位',
    )
    const japanese = await store.retrieve('conversation-1', '東京の天気')
    expect(japanese.notes.map((note) => note.text)).toEqual([
      'ユーザーは東京に住んでいます',
    ])

    await store.upsertSummary({
      conversationId: 'conv-cjk',
      summary: '東京の天気について話した',
      topics: ['天気'],
    })
    const withSummary = await store.retrieve('conversation-2', '東京の天気')
    expect(
      withSummary.summaries.map((summary) => summary.conversationId),
    ).toEqual(['conv-cjk'])
  })

  test("rewriting a learned note makes it the user's own", async () => {
    const store = useTempDb()
    const learned = await store.addNote({
      text: 'Checkout page is slow',
      kind: 'preference',
      source: 'auto',
    })

    const pinnedOnly = await store.updateNote(learned.id, { pinned: true })
    expect(pinnedOnly?.source).toBe('auto')

    const rewritten = await store.updateNote(learned.id, {
      text: 'If a checkout fails, stop and tell me',
      pinned: true,
    })
    expect(rewritten?.source).toBe('explicit')
    expect(rewritten?.pinned).toBe(true)

    const service = new MemoryService({ store })
    const retrieval = await service.retrieve('checkout', 'conversation-1')
    expect(retrieval.notes.map((note) => note.text)).toContain(
      'If a checkout fails, stop and tell me',
    )
  })

  test('site rules follow the notes switch and hide learned stop rules', async () => {
    const store = useTempDb()
    await store.addNote({
      text: 'Open pull requests as drafts',
      kind: 'site_rule',
      scope: 'github.com',
    })
    await store.addNote({
      text: 'When a click fails, stop and tell me',
      kind: 'site_rule',
      scope: 'github.com',
      source: 'auto',
    })
    await store.addNote({
      text: 'If a click fails, stop and tell me',
      kind: 'site_rule',
      scope: 'github.com',
      source: 'explicit',
    })

    const rules = await store.listSiteRules('https://github.com/org/repo')
    expect(rules.map((rule) => rule.text).sort()).toEqual([
      'If a click fails, stop and tell me',
      'Open pull requests as drafts',
    ])

    await store.updateSettings({ notesEnabled: false })
    expect(await store.listSiteRules('https://github.com/org/repo')).toEqual([])
  })

  test('markNotesUsed bumps the usage counters', async () => {
    const store = useTempDb()
    const note = await store.addNote({ text: 'Prefers dark mode' })
    await store.markNotesUsed([note.id])

    const used = await store.getNote(note.id)
    expect(used?.useCount).toBe(1)
    expect(used?.lastUsedAt).toBeNumber()
  })
})

describe('buildFtsQuery', () => {
  test('quotes tokens and drops stop words and duplicates', () => {
    expect(buildFtsQuery('What is the weather like?')).toBe(
      '"weather" OR "like"',
    )
    expect(buildFtsQuery('a b !!!')).toBeNull()
  })

  test('keeps word marks and normalises accents and Turkish dotted I', () => {
    expect(buildFtsQuery('हिन्दी')).toBe('"हिन्दी"')
    expect(buildFtsQuery('दिल्ली')).toBe('"दिल्ली"')
    expect(buildFtsQuery('re\u0301sume\u0301')).toBe('"résumé"')
    expect(buildFtsQuery('İstanbul')).not.toContain('"stanbul"')
    expect(buildFtsQuery('İstanbul')).not.toBeNull()
  })
})
