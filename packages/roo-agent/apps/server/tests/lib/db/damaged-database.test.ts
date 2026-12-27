/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { type DbHandle, openRooDatabase } from '../../../src/lib/db/client'
import { readNotice } from '../../../src/lib/db/damaged/notice'
import { conversations } from '../../../src/lib/db/schema'
import { trackStatements } from '../../../src/lib/db/statements'

const PAGE = 4096
const CHATS = 40

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('a damaged database', () => {
  it('header overwritten: every chat and setting comes over', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(0x5a, 0, 100))
    const before = hashes(dbPath)

    const db = open({ dbPath })

    expect(chatIds(db)).toEqual(allChats())
    expect(chatText(db, 'chat-7')).toBe(textOf(7))
    expect(count(db, 'providers')).toBe(1)
    expect(count(db, 'scheduled_jobs')).toBe(1)
    expect(count(db, 'memory_notes')).toBe(5)
    expect(readNotice(dir)).toMatchObject({
      chats: CHATS,
      cutShort: 0,
      complete: true,
    })
    expectKept(dir, before)
  })

  it('first page destroyed: chats are found without the table list', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => randomise(file, 0, PAGE))
    const before = hashes(dbPath)

    const db = open({ dbPath })

    expect(chatIds(db)).toEqual(allChats())
    expect(chatText(db, 'chat-39')).toBe(textOf(39))
    expect(count(db, 'providers')).toBe(1)
    expect(count(db, 'memory_notes')).toBe(5)
    expect(searchNotes(db, 'note')).toBe(5)
    expectKept(dir, before)
  })

  it('first page destroyed in a database made without migration files', () => {
    const { dbPath } = makeDatabase({ migrationsDir: '/nowhere' })
    damage(dbPath, (file) => randomise(file, 0, PAGE))

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
  })

  it('cut short: the chats in the rest of the file come over', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.subarray(0, file.length * 0.8))
    const before = hashes(dbPath)

    const db = open({ dbPath })

    const found = chatIds(db)
    expect(found.length).toBeGreaterThan(5)
    for (const id of found) expect(allChats()).toContain(id)
    expect(readNotice(dir)).toMatchObject({
      chats: found.length,
      complete: false,
    })
    expectKept(dir, before)
  })

  it('cut short in a long chat: its start comes over, if it is certain', async () => {
    for (const hadHole of [false, true]) {
      const { dbPath, dir } = makeDatabase({
        // An early chat that grew: its row is in front, its text at the end.
        change: (sqlite) =>
          sqlite
            .query("UPDATE conversations SET messages = ? WHERE id = 'chat-1'")
            .run(
              JSON.stringify([message('m', 'hello'), ...longChat().messages]),
            ),
      })
      const page = pageWith(dbPath, 'needle-6')
      damage(dbPath, (file) => file.subarray(0, (page - 1) * PAGE))
      // After a hole in the log, the next page can be another chat's.
      if (hadHole) writeFileSync(join(dir, 'roo-lost-log-1.sqlite-wal'), '')

      const running = open({ dbPath })
      const text = await readChat(running, 'chat-1')
      expect(text).toStartWith('hello')
      expect(text.includes('needle-3')).toBe(!hadHole)
    }
  })

  it('emptied file: the chats still in the log come over', () => {
    const { dbPath, dir } = makeDatabase({ keepLog: true })
    writeFileSync(dbPath, '')
    const before = hashes(dbPath)

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expectKept(dir, before)
  })

  it('emptied file without a log: Roo starts and says so', () => {
    const { dbPath, dir } = makeDatabase()
    writeFileSync(dbPath, '')

    const db = open({ dbPath, usedBefore: true })

    expect(chatIds(db)).toEqual([])
    expect(readNotice(dir)).toMatchObject({ chats: 0, complete: false })
  })

  it('random bytes: Roo starts with an empty database', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => randomise(file, 0, file.length))
    const before = hashes(dbPath)

    const db = open({ dbPath })

    expect(chatIds(db)).toEqual([])
    db.db.insert(conversations).values(chatRow(1)).run()
    expect(chatIds(db)).toEqual(['chat-1'])
    expect(readNotice(dir)).toMatchObject({ chats: 0, complete: false })
    expectKept(dir, before)
  })

  it('a page in the middle: noticed by a query, repaired at the next start', () => {
    const { dbPath, dir } = makeDatabase()
    const page = pageOf(dbPath, 'conversations')
    damage(dbPath, (file) => randomise(file, (page - 1) * PAGE, PAGE))

    const running = open({ dbPath })
    expect(() => chatIds(running)).toThrow(/malformed/)
    // The file stays in place while Roo uses it.
    expect(keptFiles(dir)).toEqual([])
    running.sqlite.close()

    const db = open({ dbPath })
    expect(chatIds(db)).toEqual(allChats())
    expect(chatText(db, 'chat-12')).toBe(textOf(12))
    expect(keptFiles(dir)).toHaveLength(1)
  })

  it('a page inside one long chat: its other messages come over', async () => {
    const { dbPath, dir } = makeDatabase({ longChat: true })
    const page = pageWith(dbPath, 'needle-5')
    damage(dbPath, (file) => randomise(file, (page - 1) * PAGE, PAGE))
    const running = open({ dbPath })
    await expect(readChat(running, 'long')).rejects.toThrow(/malformed/)
    running.sqlite.close()

    const db = open({ dbPath })

    const text = await readChat(db, 'long')
    expect(text).toContain('needle-1')
    expect(text).not.toContain('needle-5')
    expect(chatIds(db)).toHaveLength(CHATS + 1)
    expect(readNotice(dir)).toMatchObject({
      chats: CHATS + 1,
      cutShort: 1,
      // The rest of its pages belongs to nothing now.
      complete: false,
    })
  })

  it('a page inside a chat of an older version: its other messages come over', async () => {
    const { dbPath } = makeDatabase()
    const running = open({ dbPath })
    const old = Array.from({ length: 9 }, (_, index) => ({
      id: `old-${index}`,
      role: 'user',
      content: `needle-${index} ${'filler '.repeat(900)}`,
    }))
    const odd = { id: 'odd', role: 'user', parts: [null, { text: 'asked' }] }
    const replies = old.map((reply) => ({ ...reply, role: 'assistant' }))
    for (const [id, messages] of [
      ['old', old],
      ['odd', [odd, ...replies]],
    ] as const) {
      running.db
        .insert(conversations)
        .values({ ...chatRow(0), id, messages: messages as never })
        .run()
    }
    running.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    running.sqlite.close()
    damage(dbPath, (file) => {
      file.fill(0x5a, 0, 100)
      const first = file.indexOf('needle-5')
      for (const at of [first, file.indexOf('needle-5', first + 1)]) {
        randomise(file, Math.floor(at / PAGE) * PAGE, PAGE)
      }
    })

    const store = new DbConversationStore({ db: open({ dbPath }).db })
    const [chat, other] = [await store.get('old'), await store.get('odd')]
    // The page also has the end of message 4.
    expect(chat?.messages.slice(0, 4).map(({ id }) => id)).toEqual(
      old.slice(0, 4).map(({ id }) => id),
    )
    expect(chat?.lastUserMessage).toStartWith('needle-')
    expect(other?.messages.length).toBeGreaterThanOrEqual(4)
    expect(other?.lastUserMessage).toBe('asked')
  })

  it('the list of migrations: no migration runs twice', () => {
    for (const at of [2048, 2560, 3584]) {
      const { dbPath, dir } = makeDatabase()
      const page = pageOf(dbPath, '__drizzle_migrations')
      damage(dbPath, (file) =>
        file.fill(0, (page - 1) * PAGE + at, (page - 1) * PAGE + at + 512),
      )
      const before = hashes(dbPath)

      expect(chatIds(open({ dbPath }))).toEqual(allChats())
      expect(readNotice(dir)).toMatchObject({ chats: CHATS, complete: true })
      expectKept(dir, before)
    }
  })

  it('every table comes over, and nothing that was not there', () => {
    for (const length of [100, PAGE]) {
      const { dbPath } = makeDatabase({ change: fillEveryTable })
      const before = everyRow(dbPath)
      damage(dbPath, (file) => file.fill(0x5a, 0, length))

      const db = open({ dbPath })
      db.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      expect(everyRow(dbPath)).toEqual(before)
    }
  })

  it('two chats with one row number: SQLite shows both, so both come over', () => {
    const { dbPath } = makeDatabase()
    const page = pageOf(dbPath, '__drizzle_migrations')
    damage(dbPath, (file) => {
      setRowNumber(file, 'chat-10', 11, 3)
      file.fill(0, page * PAGE - 512, page * PAGE)
    })

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expect(keptFiles(dirname(dbPath))).toHaveLength(1)
  })

  it('a whole chat stays when a newer copy of it is broken', async () => {
    const { dbPath, dir } = makeDatabase()
    const page = pageOf(dbPath, '__drizzle_migrations')
    damage(dbPath, (file) => {
      // Chat 12 becomes a second, newer chat 11 with a hole in its text.
      const copy = file.indexOf('chat-12[{')
      file.write('chat-11', copy)
      file.fill(0, copy + 60, copy + 80)
      file.fill(0, page * PAGE - 512, page * PAGE)
    })

    const db = open({ dbPath })
    expect(chatText(db, 'chat-11')).toBe(textOf(11))
    expect(readNotice(dir)).toMatchObject({ chats: CHATS - 1, cutShort: 1 })
  })

  it('a broken chat gets no text of a chat of the same length', async () => {
    const second = JSON.stringify(
      Array.from({ length: 200 }, () => message('left-2', 'ccc')),
    )
    const start = message('left-1', 'the start')
    const empty = JSON.stringify([start, message('left-1', '')]).length
    const first = JSON.stringify([
      start,
      message('left-1', 'a'.repeat(second.length - empty)),
    ])
    const { dbPath } = makeDatabase({
      change: (sqlite) => {
        for (const [id, messages] of [
          ['left-1', first],
          ['left-2', second],
        ]) {
          sqlite
            .query(
              "INSERT INTO conversations (id, messages, target_type, last_messaged_at, created_at, updated_at) VALUES (?, ?, 'browseros', 1, 1, 1)",
            )
            .run(id, messages)
        }
      },
    })
    const page = pageOf(dbPath, '__drizzle_migrations')
    damage(dbPath, (file) => {
      // The first chat goes on in the second one, whose own row is gone.
      const row = file.indexOf('left-2[{')
      const from = file.indexOf('a'.repeat(PAGE - 4)) - 4
      const to = Math.floor(file.indexOf('ccc', row + PAGE) / PAGE) * PAGE
      file.copy(file, from, to, to + 4)
      file.fill(0, row - 20, row + 60)
      file.fill(0, page * PAGE - 512, page * PAGE)
    })

    const running = open({ dbPath })
    const text = await readChat(running, 'left-1')
    expect(text).toBe('the start')
    const title = running.sqlite
      .query<{ title: string | null }, []>(
        "SELECT last_user_message AS title FROM conversations WHERE id = 'left-1'",
      )
      .get()?.title
    expect(title ?? '').not.toContain('ccc')
  })

  it('does not put pages of one chat into another', async () => {
    const { dbPath } = makeDatabase({ longChat: true })
    // The long chat's fourth page now leads into the pages of chat 39.
    const from = pageWith(dbPath, 'needle-3')
    const to = pageWith(dbPath, 'chat 39 says') + 1
    damage(dbPath, (file) => file.writeUInt32BE(to, (from - 1) * PAGE))
    const running = open({ dbPath })
    await readChat(running, 'long').catch(() => {})
    running.sqlite.close()

    const text = await readChat(open({ dbPath }), 'long')
    expect(text).not.toContain('word')
  })

  it('does not bring deleted chats back', () => {
    const { dbPath } = makeDatabase({
      change: (sqlite) =>
        sqlite.exec("DELETE FROM conversations WHERE id <> 'chat-3'"),
    })
    const page = pageOf(dbPath, '__drizzle_migrations')
    damage(dbPath, (file) => randomise(file, (page - 1) * PAGE, PAGE))

    expect(chatIds(open({ dbPath }))).toEqual(['chat-3'])
  })

  it('an old version of a table page: the chats behind it come over', () => {
    let old = Buffer.alloc(0)
    const { dbPath, dir } = makeDatabase({
      change: (sqlite) => {
        old = onDisk(sqlite)
        addChats(sqlite, CHATS, CHATS + 30)
      },
    })
    // As after a power cut: this page is from before the new chats.
    restorePage(dbPath, old, pageOf(dbPath, 'conversations'))
    suspect(dbPath)

    const db = open({ dbPath })
    expect(chatIds(db)).toEqual(allChats(CHATS + 30))
    expect(readNotice(dir)).toMatchObject({
      chats: CHATS + 30,
      complete: false,
    })
  })

  it('the same on pages the file wrongly calls free', () => {
    let old = Buffer.alloc(0)
    const { dbPath } = makeDatabase({
      change: (sqlite) => {
        addChats(sqlite, 100, 140)
        sqlite.exec("DELETE FROM conversations WHERE id LIKE 'chat-1__'")
        old = onDisk(sqlite)
        addChats(sqlite, CHATS, CHATS + 30)
      },
    })
    // The list of free pages begins in the first page and goes on in another.
    restorePage(dbPath, old, 1)
    restorePage(dbPath, old, old.readUInt32BE(32))
    restorePage(dbPath, old, pageOf(dbPath, 'conversations'))
    suspect(dbPath)

    expect(chatIds(open({ dbPath }))).toEqual(allChats(CHATS + 30))
  })

  it('a chat SQLite only shows when asked for it by its id', () => {
    const { dbPath } = makeDatabase()
    // Both ways through the table end before they get to chat 12.
    for (const chat of [5, 20]) {
      const page = pageWith(dbPath, `chat ${chat} says`)
      damage(dbPath, (file) => randomise(file, (page - 1) * PAGE, PAGE))
    }
    damage(dbPath, (file) => {
      file[file.indexOf('word', file.indexOf('chat 12 says'))] = 0xff
    })
    suspect(dbPath)

    const db = open({ dbPath })
    expect(chatIds(db)).toContain('chat-12')
    expect(chatText(db, 'chat-12')).toBe(textOf(12).replace('w', '\uFFFD'))
  })

  it('says so when a chat is nowhere in the file any more', () => {
    let old = Buffer.alloc(0)
    const { dbPath, dir } = makeDatabase({
      change: (sqlite) => {
        old = onDisk(sqlite)
        sqlite.exec(
          `INSERT INTO conversations (id, messages, target_type, last_messaged_at, created_at, updated_at)
           VALUES ('gone', '[]', 'browseros', 9999, 1, 1)`,
        )
      },
    })
    const page = pageWith(dbPath, 'gone[]')
    restorePage(dbPath, old, page)
    suspect(dbPath)

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expect(readNotice(dir)).toMatchObject({ chats: CHATS, complete: false })
  })

  it('deleted chats and tasks stay deleted when the list of free pages is old', () => {
    let old = Buffer.alloc(0)
    const { dbPath } = makeDatabase({
      change: (sqlite) => {
        for (let job = 0; job < 200; job += 1) {
          sqlite.exec(
            `INSERT INTO scheduled_jobs (id, name, query, schedule_type, created_at, updated_at) VALUES ('old-${job}', 'Old', '${'do it '.repeat(20)}', 'daily', 1, 1)`,
          )
        }
        old = onDisk(sqlite)
        sqlite.exec("DELETE FROM scheduled_jobs WHERE id LIKE 'old-%'")
        sqlite.exec(
          'DELETE FROM conversations WHERE last_messaged_at BETWEEN 1005 AND 1030',
        )
      },
    })
    restorePage(dbPath, old, 1)
    suspect(dbPath)

    const db = open({ dbPath })
    expect(chatIds(db)).toEqual(
      allChats().filter((id) => {
        const index = Number(id.slice('chat-'.length))
        return index < 5 || index > 30
      }),
    )
    expect(count(db, 'scheduled_jobs')).toBe(1)
  })

  it('is seen although a broken search index stops the check', () => {
    const { dbPath } = makeDatabase()
    const chats = pageOf(dbPath, 'conversations')
    const index = pageOf(dbPath, 'memory_notes_fts_config')
    damage(dbPath, (file) => {
      randomise(file, (chats - 1) * PAGE, PAGE)
      // No rows: the index has lost the number of its version.
      file.fill(0, (index - 1) * PAGE + 3, (index - 1) * PAGE + 5)
    })
    suspect(dbPath)
    expect(chatIds(open({ dbPath }))).toEqual(allChats())
  })

  it('a wrong letter in the list of tables: nothing is lost', () => {
    const { dbPath } = makeDatabase()
    // SQLite then misses the table that others belong to.
    damage(dbPath, (file) => {
      const at = file.indexOf('CREATE TABLE `memory_notes`')
      expect(at).toBeGreaterThan(0)
      file.write('CREATE TABLE `memory_nodes`', at)
    })
    const db = open({ dbPath })
    expect(chatIds(db)).toEqual(allChats())
    expect(count(db, 'memory_notes')).toBe(5)
  })

  it.each([
    ['a letter', 'x'],
    ['a quote', '"'],
    ['a zero byte', '\0'],
  ])('is %s in the name of a table', (_, broken) => {
    for (const table of ['conversations', 'memory_notes']) {
      const { dbPath } = makeDatabase()
      damageInList(dbPath, table, (file, row) =>
        file.write(broken, row + 'table'.length + 6),
      )
      const db = open({ dbPath })
      expect(chatIds(db)).toEqual(allChats())
      expect(count(db, 'memory_notes')).toBe(5)
    }
  })

  it('is the name of a table wherever it is written', () => {
    const { dbPath } = makeDatabase()
    damageInList(dbPath, 'conversations', (file, row) => {
      file.write('x', row + 'tablecon'.length)
      file.write('y', row + 'tableconversationscon'.length)
    })
    expect(chatIds(open({ dbPath }))).toEqual(allChats())
  })

  it('is an unreadable letter where the list says what and whose a table is', () => {
    const table = 'remote_settings'
    for (const at of [2, 'table'.length + 3, `table${table}`.length + 3]) {
      const { dbPath } = makeDatabase({
        change: (sqlite) =>
          sqlite.exec(
            "INSERT INTO remote_settings (id, enabled, updated_at) VALUES ('main', 0, 7)",
          ),
      })
      damageInList(dbPath, table, (file, row) => {
        file[row + at] = 0xd7
      })
      expect(count(open({ dbPath }), table)).toBe(1)
    }
  })

  it.each([
    ['a word', 'CREATE', 'CREXTE'],
    ['a column', 'last_messaged_at', 'last_messagXd_at'],
    ['a type', 'text', '(ext'],
  ])('is %s in the definition of a table', (_, right, wrong) => {
    // The two ways to make the tables put the columns in a different order.
    for (const migrationsDir of [undefined, '/nowhere']) {
      const { dbPath, dir } = makeDatabase({ migrationsDir })
      damageInList(dbPath, 'conversations', (file, row) =>
        file.write(wrong, file.indexOf(right, row)),
      )
      const db = open({ dbPath })
      expect(keptFiles(dir)).toHaveLength(1)
      expect(chatIds(db)).toEqual(allChats())
      expect(count(db, 'memory_notes')).toBe(5)
    }
  })

  it('is a column that a rule of the table needs', () => {
    // SQLite finds this file fine for reading, and refuses it for writing.
    const { dbPath, dir } = makeDatabase()
    damageInList(dbPath, 'providers', (file, row) =>
      file.write('context_windXw', file.indexOf('context_window', row)),
    )
    const db = open({ dbPath })
    expect(keptFiles(dir)).toHaveLength(1)
    expect(chatIds(db)).toEqual(allChats())
    expect(count(db, 'memory_notes')).toBe(5)
  })

  it('is a broken search index alone: the new one can be searched', () => {
    const { dbPath, dir } = makeDatabase()
    const index = pageOf(dbPath, 'memory_notes_fts_config')
    damage(dbPath, (file) =>
      file.fill(0, (index - 1) * PAGE + 3, (index - 1) * PAGE + 5),
    )
    suspect(dbPath)
    const db = open({ dbPath })
    expect(keptFiles(dir)).toHaveLength(1)
    expect(chatIds(db)).toEqual(allChats())
    expect(searchNotes(db, 'note')).toBe(5)
  })

  // Windows has no Unix file modes to keep.
  it.skipIf(process.platform === 'win32')(
    'leaves the new file to the same people as the old one',
    () => {
      for (const mode of [0o600, 0o640]) {
        const { dbPath } = makeDatabase()
        damage(dbPath, (file) => file.fill(0x5a, 0, 100))
        chmodSync(dbPath, mode)
        open({ dbPath })
        expect(lstatSync(dbPath).mode & 0o777).toBe(mode)
        expect(lstatSync(`${dbPath}-wal`).mode & 0o777).toBe(mode)
      }
    },
  )

  it('does not start an interrupted run again', () => {
    const { dbPath } = makeDatabase({
      change: (sqlite) =>
        sqlite.exec(
          "INSERT INTO conversation_run_states (conversation_id, run_id, mode, status, user_request, request_json, started_at, updated_at) VALUES ('chat-1', 'run', 'native', 'running', 'pay', '{}', 1, 1)",
        ),
    })
    damage(dbPath, (file) => file.fill(0, 0, 100))

    expect(count(open({ dbPath }), 'conversation_run_states')).toBe(0)
  })

  it('is replaced again when it is damaged again at once', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(1, 0, 100))
    const first = hash(dbPath)
    open({ dbPath }).sqlite.close()
    damage(dbPath, (file) => file.fill(2, 0, 100))
    const second = hash(dbPath)

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expect(
      keptFiles(dir)
        .map((name) => hash(join(dir, name)))
        .sort(),
    ).toEqual([first, second].sort())
  })

  // On Windows SQLite looks for the log next to the link, not the real file.
  it.skipIf(process.platform === 'win32')(
    'a link stays a link, and the damaged file stays next to the real one',
    () => {
      const { dbPath, dir } = makeDatabase()
      damage(dbPath, (file) => file.fill(1, 0, 100))
      const before = hashes(dbPath)
      const link = join(tempDir(), 'roo.sqlite')
      symlinkSync(dbPath, link)

      expect(chatIds(open({ dbPath: link }))).toEqual(allChats())
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(hashes(join(dir, keptFiles(dir)[0]))).toEqual(before)
      expect(readNotice(join(link, '..'))).toMatchObject({ chats: CHATS })
      expect(leftovers(dir)).toEqual([])
    },
  )

  it('keeps the rescued chats when the last move fails', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(1, 0, 100))
    const before = hashes(dbPath)

    const allow = refuse('renameSync', 'new.sqlite')
    expect(() => void open({ dbPath })).toThrow(/tries again/)
    expect(() => void open({ dbPath })).toThrow(/tries again/)
    allow()

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expect(readNotice(dir)).toMatchObject({ chats: CHATS, complete: true })
    expectKept(dir, before)
  })

  it('tells the user at the next start when the message could not be saved', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(1, 0, 100))

    const allow = refuse('writeFileSync', 'damaged-database-notice')
    const running = open({ dbPath })
    allow()
    expect(chatIds(running)).toEqual(allChats())
    expect(readNotice(dir)).toBeNull()
    running.sqlite.close()

    open({ dbPath })
    expect(readNotice(dir)).toMatchObject({ chats: CHATS, complete: true })
    expect(leftovers(dir)).toEqual([])
  })

  it('counts the chats in the new file, not in the plan', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(1, 0, 100))
    const allow = refuse('renameSync', 'new.sqlite')
    expect(() => void open({ dbPath })).toThrow(/tries again/)
    allow()
    // An older Roo starts in between and makes a database of its own.
    const other = trackStatements(new Database(makeDatabase().dbPath))
    other.exec("DELETE FROM conversations WHERE id <> 'chat-3'")
    other.exec("UPDATE conversations SET id = 'made-later'")
    other.exec(`VACUUM INTO '${dbPath}'`)
    other.close()

    const db = open({ dbPath })
    expect(chatIds(db)).toEqual([...allChats(), 'made-later'].sort())
    expect(readNotice(dir)).toMatchObject({ chats: CHATS + 1 })
    expect(leftovers(dir)).toEqual([])
  })

  it('completes a replacement that was cut off between two moves', () => {
    const { dbPath, dir } = makeDatabase()
    const kept = join(dir, 'roo-damaged-2026-12-26-010203.sqlite')
    const work = `${dbPath}.replace-work`
    mkdirSync(work)
    copyFileSync(dbPath, join(work, 'new.sqlite'))
    damage(dbPath, (file) => file.fill(1, 0, 100))
    const before = hash(dbPath)
    writeFileSync(
      `${dbPath}.replace-plan.json`,
      JSON.stringify({
        moves: [{ from: dbPath, to: kept }],
        replacement: { from: join(work, 'new.sqlite'), to: dbPath },
        fingerprint: '',
        notice: {
          kind: 'replaced',
          id: 'a',
          keptFile: kept,
          chats: 40,
          cutShort: 0,
          complete: true,
        },
      }),
    )
    renameSync(dbPath, kept)

    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expect(hash(kept)).toBe(before)
    expect(readNotice(dir)?.keptFile).toBe(kept)
    expect(leftovers(dir)).toEqual([])
  })

  it('runs newer migrations over the rows it brought over', () => {
    const { dbPath } = makeDatabase({
      change: (sqlite) => {
        sqlite.exec('DROP TABLE conversation_run_states')
        sqlite.exec('DROP TABLE site_recipes')
        sqlite.exec(
          'DELETE FROM __drizzle_migrations WHERE created_at >= 1796844990459',
        )
      },
    })
    damage(dbPath, (file) => file.fill(0, 0, 100))

    const db = open({ dbPath })
    expect(chatIds(db)).toEqual(allChats())
    expect(count(db, 'site_recipes')).toBe(0)
  })
})

describe('a database that is not damaged stays where it is', () => {
  it('healthy, also with a log', () => {
    const { dbPath, dir } = makeDatabase({ keepLog: true })
    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expectUntouched(dir)
  })

  it('a first start that stopped before anything was written', () => {
    const dir = tempDir()
    const dbPath = join(dir, 'roo.sqlite')
    writeFileSync(dbPath, '')
    expect(chatIds(open({ dbPath }))).toEqual([])
    expectUntouched(dir)
  })

  it('a log whose last write was cut off', () => {
    const { dbPath, dir } = makeDatabase({ keepLog: true })
    const log = readFileSync(`${dbPath}-wal`)
    writeFileSync(`${dbPath}-wal`, log.subarray(0, log.length - 2000))
    expect(chatIds(open({ dbPath })).length).toBeGreaterThanOrEqual(CHATS - 1)
    expectUntouched(dir)
  })

  it('a log with a hole at any place: Roo shows what SQLite shows', () => {
    const { dbPath } = makeDatabase({ keepLog: true, longChat: true })
    const file = readFileSync(dbPath)
    const log = readFileSync(`${dbPath}-wal`)
    const frames = Math.floor((log.length - 32) / (PAGE + 24))
    for (let frame = 0; frame < frames; frame += Math.ceil(frames / 12)) {
      const dir = tempDir()
      const copy = join(dir, 'roo.sqlite')
      const holed = Buffer.from(log)
      randomise(holed, frameAt(frame) + 24, PAGE)
      writeFileSync(copy, file)
      writeFileSync(`${copy}-wal`, holed)
      const plain = chatsSqliteSees(copy)

      expect(chatIds(open({ dbPath: copy }))).toEqual(plain)
      expectUntouched(dir)
      const [lost] = readdirSync(dir).filter((it) => it.includes('lost-log'))
      if (frame < frames / 2) {
        expect(hash(join(dir, lost))).toBe(
          createHash('sha256').update(holed).digest('hex'),
        )
      }
    }
  })

  it('SQLite went on behind a hole in the log: old pages stay old', () => {
    const { dbPath, dir } = makeDatabase({ keepLog: true })
    const log = readFileSync(`${dbPath}-wal`)
    const frames = Math.floor((log.length - 32) / (PAGE + 24))
    randomise(log, frameAt(frames - 20) + 24, PAGE)
    writeFileSync(`${dbPath}-wal`, log)
    const other = trackStatements(new Database(dbPath))
    cleanups.push(() => other.close())
    other.exec("UPDATE conversations SET updated_at = 9000 WHERE id = 'chat-1'")
    // The end of a process that did not close its database.
    const copy = join(tempDir(), 'roo.sqlite')
    copyFileSync(dbPath, copy)
    copyFileSync(`${dbPath}-wal`, `${copy}-wal`)
    const plain = chatsSqliteSees(copy)

    const db = open({ dbPath: copy })
    expect(chatIds(db)).toEqual(plain)
    expect(
      db.sqlite
        .query("SELECT updated_at FROM conversations WHERE id = 'chat-1'")
        .values(),
    ).toEqual([[9000]])
    expectUntouched(join(copy, '..'))
    expectUntouched(dir)
  })

  // On Windows SQLite looks for the log next to the link, not the real file.
  it.skipIf(process.platform === 'win32')(
    'reached through a link while its log is half written back',
    () => {
      const { dbPath, dir } = makeDatabase({ keepLog: true })
      const log = readFileSync(`${dbPath}-wal`)
      const file = readFileSync(dbPath)
      const frames = Math.floor((log.length - 32) / (PAGE + 24))
      const pages = new Map<number, Buffer>()
      for (let frame = 0; frame < frames; frame += 1) {
        const at = frameAt(frame)
        pages.set(log.readUInt32BE(at), log.subarray(at + 24, at + 24 + PAGE))
      }
      const done = [...pages.keys()].sort((a, b) => a - b).slice(0, 30)
      const written = Buffer.alloc(Math.max(file.length, 30 * PAGE))
      file.copy(written)
      for (const page of done) pages.get(page)?.copy(written, (page - 1) * PAGE)
      writeFileSync(dbPath, written)
      const link = join(tempDir(), 'roo.sqlite')
      symlinkSync(dbPath, link)

      expect(chatIds(open({ dbPath: link }))).toEqual(allChats())
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expectUntouched(dir)
    },
  )

  it('has a chat whose text is damaged: it opens with its other messages', async () => {
    const { dbPath, dir } = makeDatabase({ longChat: true })
    damage(dbPath, (file) => {
      const at = file.indexOf('needle-5')
      file.fill(0, at, at + 200)
    })
    for (let start = 0; start < 3; start += 1) {
      const db = open({ dbPath })
      const text = await readChat(db, 'long')
      expect(text).toContain('needle-4')
      expect(text).toContain('needle-6')
      expect(text).not.toContain('needle-5')
      const store = new DbConversationStore({ db: db.db })
      expect((await store.search('needle', 10)).length).toBeGreaterThan(0)
      db.sqlite.close()
    }
    expect(keptFiles(dir)).toEqual([])
    // About the chat (see damaged-chat.test.ts), not about the database.
    expect(readNotice(dir)).toMatchObject({ kind: 'chat' })
  })

  it('locked by another process', async () => {
    const { dbPath, dir } = makeDatabase()
    await holdOpen(
      dbPath,
      'PRAGMA locking_mode = EXCLUSIVE;BEGIN EXCLUSIVE;DELETE FROM memory_notes',
    )
    expect(() => void open({ dbPath })).toThrow(/locked/)
    expectUntouched(dir)
  }, 60_000) // Roo waits half a minute for the other one.

  it('really damaged, but open in a second Roo', async () => {
    const { dbPath, dir } = makeDatabase()
    await holdOpen(dbPath, 'SELECT count(*) FROM conversations')
    damage(dbPath, (file) => file.fill(0, 0, 100))
    const before = hash(dbPath)
    expect(() => void open({ dbPath })).toThrow()
    expect(hash(dbPath)).toBe(before)
    expect(keptFiles(dir)).toEqual([])
  })

  // Windows file permissions do not deny reading the way Unix modes do.
  it.skipIf(process.platform === 'win32')('no permission to read it', () => {
    const { dbPath, dir } = makeDatabase()
    chmodSync(dbPath, 0o000)
    expect(() => void open({ dbPath })).toThrow()
    chmodSync(dbPath, 0o600)
    expectUntouched(dir)
  })

  it.skipIf(process.platform === 'win32')(
    'no permission to read its log',
    () => {
      const { dbPath, dir } = makeDatabase({ keepLog: true })
      chmodSync(`${dbPath}-wal`, 0o000)
      expect(() => void open({ dbPath })).toThrow(/unable to open/)
      chmodSync(`${dbPath}-wal`, 0o600)
      expect(chatIds(open({ dbPath }))).toEqual(allChats())
      expectUntouched(dir)
    },
  )

  it('damaged in a folder Roo may not write to', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(0, 0, 100))
    const before = hash(dbPath)
    chmodSync(dir, 0o500)
    try {
      expect(() => void open({ dbPath })).toThrow()
    } finally {
      chmodSync(dir, 0o700)
    }
    expect(hash(dbPath)).toBe(before)
    expect(keptFiles(dir)).toEqual([])
  })

  it('written by a newer SQLite', () => {
    const { dbPath, dir } = makeDatabase()
    damage(dbPath, (file) => file.fill(3, 18, 20))
    expect(() => void open({ dbPath })).toThrow(/not a database/)
    expectUntouched(dir)
  })

  it('has a table definition only a newer version understands', () => {
    const { dbPath, dir } = makeDatabase({
      change: (sqlite) => {
        sqlite.exec('CREATE TABLE later (id text /* from a newer version */)')
        sqlite.exec(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('later', 1999999999999)",
        )
      },
    })
    damage(dbPath, (file) => {
      const at = file.indexOf('/* from a newer version */')
      file.write('CHECK FUTURE (id) OPTIONAL', at)
    })
    expect(() => void open({ dbPath })).toThrow(/malformed database schema/)
    expectUntouched(dir)
  })

  it('has a definition nobody understands and no list of migrations', () => {
    const { dbPath, dir } = makeDatabase({
      change: (sqlite) => sqlite.exec('DELETE FROM __drizzle_migrations'),
    })
    damage(dbPath, (file) => {
      file.write('CREATE TABLX', file.indexOf('CREATE TABLE `memory_notes`'))
    })
    expect(() => void open({ dbPath })).toThrow(/malformed database schema/)
    expectUntouched(dir)
  })

  it('has migrations from a newer Roo', () => {
    const { dbPath, dir } = makeDatabase({
      change: (sqlite) => {
        sqlite.exec('ALTER TABLE conversations ADD COLUMN mood text')
        sqlite.exec(
          "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('later', 1999999999999)",
        )
      },
    })
    expect(chatIds(open({ dbPath }))).toEqual(allChats())
    expectUntouched(dir)
  })

  it('fails a migration', () => {
    const { dbPath, dir } = makeDatabase({
      change: (sqlite) =>
        sqlite.exec(
          'DELETE FROM __drizzle_migrations WHERE created_at >= 1796846054997',
        ),
    })
    expect(() => void open({ dbPath })).toThrow(/Failed to run the query/)
    expectUntouched(dir)
  })
})

interface DatabaseOptions {
  /** Leave all data in the log instead of the main file. */
  keepLog?: boolean
  /** Adds a chat that is much longer than a page. */
  longChat?: boolean
  migrationsDir?: string
  change?: (sqlite: Database) => void
}

/** A closed Roo database with chats, a provider, a task and notes. */
function makeDatabase(options: DatabaseOptions = {}): {
  dbPath: string
  dir: string
} {
  const source = join(tempDir(), 'source.sqlite')
  const { sqlite, db } = openRooDatabase({
    dbPath: source,
    migrationsDir: options.migrationsDir,
  })
  if (options.keepLog) sqlite.exec('PRAGMA wal_autocheckpoint = 0')
  for (let index = 0; index < CHATS; index += 1) {
    db.insert(conversations).values(chatRow(index)).run()
  }
  if (options.longChat) db.insert(conversations).values(longChat()).run()
  sqlite.exec(
    "INSERT INTO providers (id, kind, type, name, model_id, context_window, api_key, is_default, created_at, updated_at) VALUES ('own', 'llm', 'openai', 'Own', 'model', 128000, 'fake-key', 1, 1, 1)",
  )
  sqlite.exec(
    "INSERT INTO scheduled_jobs (id, name, query, schedule_type, provider_id, created_at, updated_at) VALUES ('job', 'Daily', 'summarize', 'daily', 'own', 1, 1)",
  )
  for (let index = 0; index < 5; index += 1) {
    sqlite.exec(
      `INSERT INTO memory_notes (id, text, created_at, updated_at) VALUES ('n${index}', 'note ${index}', 1, 1)`,
    )
  }
  options.change?.(sqlite)

  const dir = tempDir()
  const dbPath = join(dir, 'roo.sqlite')
  if (!options.keepLog) sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  copyFileSync(source, dbPath)
  if (options.keepLog) copyFileSync(`${source}-wal`, `${dbPath}-wal`)
  sqlite.close()
  return { dbPath, dir }
}

function textOf(index: number): string {
  return `chat ${index} says üñí ${'word '.repeat(400 + index * 30)}`
}

function chatRow(index: number) {
  return {
    id: `chat-${index}`,
    messages: [message(`m${index}`, textOf(index))],
    lastUserMessage: `chat ${index}`,
    targetType: 'browseros' as const,
    lastMessagedAt: 1000 + index,
    createdAt: 1000,
    updatedAt: 1000 + index,
  }
}

function longChat() {
  return {
    ...chatRow(0),
    id: 'long',
    messages: Array.from({ length: 9 }, (_, index) =>
      message(`long-${index}`, `needle-${index} ${'filler '.repeat(900)}`),
    ),
  }
}

function message(id: string, text: string) {
  return { id, role: 'user' as const, parts: [{ type: 'text' as const, text }] }
}

function open(options: { dbPath: string; usedBefore?: boolean }): DbHandle {
  const handle = openRooDatabase(options)
  cleanups.push(() => handle.sqlite.close())
  return handle
}

function allChats(total = CHATS): string[] {
  return Array.from({ length: total }, (_, index) => `chat-${index}`).sort()
}

function addChats(sqlite: Database, from: number, to: number): void {
  const db = drizzle(sqlite)
  for (let index = from; index < to; index += 1) {
    db.insert(conversations).values(chatRow(index)).run()
  }
}

/** The file as it is now. */
function onDisk(sqlite: Database): Buffer {
  sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  return readFileSync(sqlite.filename)
}

/**
 * Changes a table's row in the list of tables, and what is left of that row in
 * unused places: only one of them counts, and a test can't see which.
 */
function damageInList(
  dbPath: string,
  table: string,
  change: (file: Buffer, row: number) => void,
): void {
  damage(dbPath, (file) => {
    const start = `table${table}${table}`
    const rows: number[] = []
    for (let at = file.indexOf(start); at >= 0; ) {
      rows.push(at)
      at = file.indexOf(start, at + 1)
    }
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) change(file, row)
  })
}

/** Puts one page back to an older version. */
function restorePage(dbPath: string, old: Buffer, page: number): void {
  damage(dbPath, (file) => {
    old.copy(file, (page - 1) * PAGE, (page - 1) * PAGE, page * PAGE)
  })
}

/** Makes the next start check the whole file, as after a failed query. */
function suspect(dbPath: string): void {
  writeFileSync(`${dbPath}.check-at-start`, '')
}

function chatIds({ db }: DbHandle): string[] {
  return db
    .select()
    .from(conversations)
    .all()
    .map((row) => row.id)
    .sort()
}

function chatText({ db }: DbHandle, id: string): string {
  const row = db
    .select()
    .from(conversations)
    .all()
    .find((chat) => chat.id === id)
  return (row?.messages ?? [])
    .flatMap((entry) => entry.parts)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

/** Reads a chat the way the app does. */
async function readChat({ db }: DbHandle, id: string): Promise<string> {
  const chat = await new DbConversationStore({ db }).get(id)
  return (chat?.messages ?? [])
    .flatMap((entry) => entry.parts)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
}

/** Tables a repair fills, with their columns. */
function tablesOf(sqlite: Database) {
  return sqlite
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'
         AND name NOT IN ('__drizzle_migrations', 'conversation_run_states')`,
    )
    .all()
    .map(({ name }) => ({
      name,
      columns: sqlite
        .query<{ name: string; type: string }, []>(
          `PRAGMA table_info("${name}")`,
        )
        .all(),
    }))
}

function fillEveryTable(sqlite: Database): void {
  sqlite.exec('PRAGMA foreign_keys = OFF')
  const isList =
    /messages|tags|topics|domains|hosts|headers|args|calls|input|steps|json|days|notices/
  for (const { name, columns } of tablesOf(sqlite)) {
    for (let row = 2; row <= 4; row += 1) {
      const values = columns.map((column) => {
        if (/int/i.test(column.type)) return row
        if (/real|num/i.test(column.type)) return row + 0.5
        return isList.test(column.name) ? '[]' : `${name} ${column.name} ${row}`
      })
      sqlite
        .query(
          `INSERT INTO "${name}" VALUES (${columns.map(() => '?').join(', ')})`,
        )
        .run(...values)
    }
  }
}

function everyRow(dbPath: string): Record<string, unknown[]> {
  const sqlite = trackStatements(new Database(dbPath))
  try {
    return Object.fromEntries(
      tablesOf(sqlite).map(({ name }) => [
        name,
        sqlite
          .query(`SELECT * FROM "${name}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    )
  } finally {
    sqlite.close()
  }
}

/** Makes one kind of file change fail, as Windows does for a file in use. */
function refuse(
  name: 'renameSync' | 'writeFileSync',
  path: string,
): () => void {
  const real = { ...fs }
  const call = real[name] as (...args: unknown[]) => unknown
  const refusing = {
    ...real,
    [name]: (...args: unknown[]) => {
      if (args.slice(0, 2).join(' ').includes(path)) {
        throw Object.assign(new Error('in use'), { code: 'EPERM' })
      }
      return call(...args)
    },
  }
  mock.module('node:fs', () => ({ ...refusing, default: refusing }))
  const allow = () => {
    mock.module('node:fs', () => ({ ...real, default: real }))
  }
  cleanups.push(allow)
  return allow
}

function count({ sqlite }: DbHandle, table: string): number {
  return (
    sqlite
      .query<{ total: number }, []>(`SELECT count(*) AS total FROM ${table}`)
      .get()?.total ?? -1
  )
}

function searchNotes({ sqlite }: DbHandle, word: string): number {
  return sqlite
    .query('SELECT rowid FROM memory_notes_fts WHERE memory_notes_fts MATCH ?')
    .all(word).length
}

/** The chats SQLite itself shows, on a copy. */
function chatsSqliteSees(dbPath: string): string[] {
  const copy = join(tempDir(), 'plain.sqlite')
  copyFileSync(dbPath, copy)
  copyFileSync(`${dbPath}-wal`, `${copy}-wal`)
  const sqlite = trackStatements(new Database(copy))
  try {
    return sqlite
      .query<{ id: string }, []>('SELECT id FROM conversations ORDER BY id')
      .all()
      .map(({ id }) => id)
  } catch {
    // Even the table can be in the part SQLite ignores.
    return []
  } finally {
    sqlite.close()
  }
}

function pageOf(dbPath: string, table: string): number {
  const sqlite = trackStatements(new Database(dbPath))
  const root = sqlite
    .query<{ rootpage: number }, [string]>(
      'SELECT rootpage FROM sqlite_master WHERE name = ?',
    )
    .get(table)?.rootpage
  sqlite.close()
  if (!root) throw new Error(`No table ${table}`)
  return root
}

function pageWith(dbPath: string, text: string): number {
  return Math.floor(readFileSync(dbPath).indexOf(text) / PAGE) + 1
}

/** Changes a chat's row number, which is right before its record's header. */
function setRowNumber(file: Buffer, id: string, from: number, to: number) {
  const values = file.indexOf(`${id}[{`)
  let header = values - 1
  while (file[header] !== values - header || file[header - 1] !== from) {
    header -= 1
    if (header < values - 40) throw new Error(`No row number of ${id}`)
  }
  file[header - 1] = to
}

function frameAt(index: number): number {
  return 32 + index * (PAGE + 24)
}

function damage(dbPath: string, change: (file: Buffer) => unknown): void {
  const file = readFileSync(dbPath)
  const changed = change(file)
  writeFileSync(dbPath, changed instanceof Buffer ? changed : file)
}

/** Repeatable noise, so a failure can be looked at again. */
function randomise(file: Buffer, start: number, length: number): void {
  let state = 12345
  for (let at = start; at < start + length; at += 1) {
    state = (state * 1103515245 + 12345) % 2147483648
    file[at] = state >> 16
  }
}

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function hashes(dbPath: string): Record<string, string> {
  return Object.fromEntries(
    ['', '-wal']
      .filter((end) => existsSync(dbPath + end))
      .map((end) => [end, hash(dbPath + end)]),
  )
}

function keptFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) =>
    /^roo-damaged-[\d-]+\.sqlite$/.test(name),
  )
}

function leftovers(dir: string): string[] {
  return readdirSync(dir).filter((name) => /replace|check-at/.test(name))
}

/** The damaged file and its log are there, byte for byte, and are named. */
function expectKept(dir: string, before: Record<string, string>): void {
  const [name, ...others] = keptFiles(dir)
  expect(others).toEqual([])
  expect(name).toMatch(/^roo-damaged-\d{4}-\d\d-\d\d-\d{6}\.sqlite$/)
  expect(hashes(join(dir, name))).toEqual(before)
  expect(readNotice(dir)?.keptFile).toBe(join(dir, name))
  expect(leftovers(dir)).toEqual([])
}

function expectUntouched(dir: string): void {
  expect(keptFiles(dir)).toEqual([])
  expect(leftovers(dir)).toEqual([])
  expect(readNotice(dir)).toBeNull()
}

/** Another process that has the database open until the test ends. */
async function holdOpen(dbPath: string, sql: string): Promise<void> {
  const other = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { Database } = require('bun:sqlite')
       const db = new Database(${JSON.stringify(dbPath)})
       for (const sql of ${JSON.stringify(sql.split(';'))}) db.query(sql).all()
       console.log('open')
       setInterval(() => db, 1000)`,
    ],
    { stdout: 'pipe' },
  )
  cleanups.push(async () => {
    other.kill()
    await other.exited
  })
  await other.stdout.getReader().read()
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'roo-damaged-db-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
