import type { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dbActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import { closeDb, initializeDb } from '../../../src/lib/db'

const sourceMigrationsDir = join(
  import.meta.dir,
  '../../../src/lib/db/migrations',
)
let dir: string
let dbPath: string
let other: ReturnType<typeof writeInOtherRoo> | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-db-two-'))
  dbPath = join(dir, 'roo.sqlite')
})

afterEach(async () => {
  closeDb()
  await (await other)?.exited
  other = undefined
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows keeps the closed database busy until its statements are collected.
  }
})

/** Runs `sql` in a second process, which then holds the write lock a while. */
async function writeInOtherRoo(
  sql = '',
  end = "db.exec('COMMIT'); db.close()",
) {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { Database } = require('bun:sqlite')
       const db = new Database(process.env.HELD_DB)
       db.exec('BEGIN IMMEDIATE')
       db.exec(process.env.HELD_SQL || 'SELECT 1')
       console.log('writing')
       setTimeout(() => { ${end} }, 400)`,
    ],
    {
      env: { ...process.env, HELD_DB: dbPath, HELD_SQL: sql },
      stdout: 'pipe',
      windowsHide: true,
    },
  )
  await child.stdout.getReader().read()
  return child
}

/** The migrations of a later version: one more step that adds a mark. */
function nextVersionMigrations(): { migrationsDir: string; stepSql: string } {
  const migrationsDir = join(dir, 'migrations')
  cpSync(sourceMigrationsDir, migrationsDir, { recursive: true })
  const journalPath = join(migrationsDir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
  const tag = '9999_next_version'
  const when = 9_000_000_000_000
  journal.entries.push({
    idx: 9999,
    version: '6',
    when,
    tag,
    breakpoints: true,
  })
  writeFileSync(journalPath, JSON.stringify(journal))
  const change = "UPDATE remote_devices SET name = name || '+'"
  writeFileSync(join(migrationsDir, `${tag}.sql`), change)
  return {
    migrationsDir,
    stepSql: `${change};
      INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('x', ${when})`,
  }
}

function createWithDevice(): void {
  initializeDb({ dbPath }).sqlite.exec(
    "INSERT INTO remote_devices (id, name, token_hash, created_at) VALUES ('d', 'phone', 'h', 1)",
  )
  closeDb()
}

function deviceName(sqlite: Database): unknown {
  return sqlite.query('SELECT name FROM remote_devices').get()
}

it('waits for another Roo that is writing instead of failing', async () => {
  initializeDb({ dbPath })
  closeDb()
  other = writeInOtherRoo()
  await other

  const { sqlite } = initializeDb({ dbPath })
  sqlite.exec("INSERT INTO remote_settings VALUES ('default', 0, 1)")

  expect(sqlite.query('SELECT id FROM remote_settings').all()).toHaveLength(1)
})

it('keeps recorded steps while another Roo is writing', async () => {
  initializeDb({ dbPath })
  other = writeInOtherRoo()
  await other

  await dbActionCacheStore.writeSteps('playbook:p', 'v1', 0, [
    { kind: 'navigate', url: 'https://example.com/' },
  ])

  expect(await dbActionCacheStore.entries('playbook:p', 'v1')).toHaveLength(1)
})

it('waits for another Roo that is creating the database', async () => {
  other = writeInOtherRoo('CREATE TABLE made_by_other (id text)')
  await other

  const { sqlite } = initializeDb({ dbPath })

  expect(sqlite.query('SELECT * FROM made_by_other').all()).toEqual([])
  expect(sqlite.query('SELECT * FROM remote_devices').all()).toEqual([])
})

it('does not repeat an update another Roo is finishing', async () => {
  createWithDevice()
  const { migrationsDir, stepSql } = nextVersionMigrations()
  other = writeInOtherRoo(stepSql)
  await other

  const { sqlite } = initializeDb({ dbPath, migrationsDir })

  expect(deviceName(sqlite)).toEqual({ name: 'phone+' })
})

it('does the update itself when the other Roo dies halfway', async () => {
  createWithDevice()
  const { migrationsDir, stepSql } = nextVersionMigrations()
  other = writeInOtherRoo(stepSql, "process.kill(process.pid, 'SIGKILL')")
  await other

  const { sqlite } = initializeDb({ dbPath, migrationsDir })

  expect(deviceName(sqlite)).toEqual({ name: 'phone+' })
})

it('waits for another Roo when the migration files are missing', async () => {
  createWithDevice()
  other = writeInOtherRoo()
  await other

  const { sqlite } = initializeDb({
    dbPath,
    migrationsDir: join(dir, 'no-migrations'),
  })

  expect(deviceName(sqlite)).toEqual({ name: 'phone' })
})
