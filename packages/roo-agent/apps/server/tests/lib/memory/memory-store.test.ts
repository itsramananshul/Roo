import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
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

  test('finds Chinese and Thai words inside a note', async () => {
    const store = useTempDb()
    await store.addNote({ text: '今天天气很好' })
    await store.addNote({ text: '我喜欢靠过道的座位' })
    await store.addNote({ text: 'สวัสดี ช่วยหาโรงแรมในกรุงเทพ' })
    expect(
      (await store.listNotes({ query: '天气' })).map((n) => n.text),
    ).toEqual(['今天天气很好'])
    expect(
      (await store.retrieve('c', '帮我选座位')).notes.map((n) => n.text),
    ).toEqual(['我喜欢靠过道的座位'])
    expect(
      (await store.listNotes({ query: 'โรงแรม' })).map((n) => n.text),
    ).toEqual(['สวัสดี ช่วยหาโรงแรมในกรุงเทพ'])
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
})
