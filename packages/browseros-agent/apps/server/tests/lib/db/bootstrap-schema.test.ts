/**
 * @license
 * Copyright 2025 BrowserOS
 */

/**
 * Schema drift guard for the no-migrations bootstrap.
 *
 * Packaged builds without Drizzle migration files (Windows/Linux) create the
 * schema from `currentSchemaStatements` and then mark every migration applied,
 * so a later real `migrate()` skips them for good. Anything the bootstrap
 * forgets is therefore missing forever. These tests build the same database
 * both ways and require them to match, and require every table and column the
 * Drizzle schema declares to exist.
 */

import type { Database as BunDatabase } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { is } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { openBrowserOsDatabase } from '../../../src/lib/db/client'
import * as schema from '../../../src/lib/db/schema'

const sourceMigrationsDir = join(
  import.meta.dir,
  '../../../src/lib/db/migrations',
)
const journal = JSON.parse(
  readFileSync(join(sourceMigrationsDir, 'meta', '_journal.json'), 'utf8'),
) as { entries: Array<{ tag: string }> }

const tempDirs: string[] = []
const openHandles: BunDatabase[] = []

afterEach(() => {
  for (const sqlite of openHandles) sqlite.close()
  openHandles.length = 0
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  tempDirs.length = 0
})

function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'browseros-db-bootstrap-'))
  tempDirs.push(dir)
  return dir
}

function open(dbPath: string, migrationsDir: string): BunDatabase {
  const { sqlite } = openBrowserOsDatabase({ dbPath, migrationsDir })
  openHandles.push(sqlite)
  return sqlite
}

/** A database built by the real migrations, the reference shape. */
function migratedDb(): BunDatabase {
  return open(join(mkTempDir(), 'migrated.sqlite'), sourceMigrationsDir)
}

/** A database built by the bootstrap, as a build without migrations does. */
function bootstrap(dbPath: string): BunDatabase {
  return open(dbPath, join(mkTempDir(), 'missing-migrations'))
}

/** A copy of the migrations folder that stops after `lastTag`. */
function migrationsUpTo(lastTag: string): string {
  const dir = join(mkTempDir(), 'migrations')
  cpSync(sourceMigrationsDir, dir, { recursive: true })
  const cut = journal.entries.findIndex((entry) => entry.tag === lastTag)
  if (cut === -1) throw new Error(`Unknown migration ${lastTag}`)
  const truncated = { ...journal, entries: journal.entries.slice(0, cut + 1) }
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(truncated))
  for (const entry of journal.entries.slice(cut + 1)) {
    rmSync(join(dir, `${entry.tag}.sql`))
  }
  return dir
}

interface Snapshot {
  objects: string[]
  tables: Record<string, unknown>
}

/**
 * Everything about the schema that behaviour depends on: every table, index,
 * trigger and view by name, and for each table its columns (by name, so
 * `ALTER TABLE ADD` ordering does not matter), indexes and foreign keys.
 */
function snapshot(sqlite: BunDatabase): Snapshot {
  const objects = sqlite
    .query<{ type: string; name: string; tbl_name: string }, []>(
      "SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .all()
  const tables: Record<string, unknown> = {}
  for (const object of objects) {
    if (object.type !== 'table') continue
    const name = object.name
    const columns = sqlite
      .query<
        {
          name: string
          type: string
          notnull: number
          dflt_value: string | null
          pk: number
        },
        []
      >(`PRAGMA table_info("${name}")`)
      .all()
      .map((column) => ({
        name: column.name,
        type: column.type.toLowerCase(),
        notnull: column.notnull,
        dflt: column.dflt_value,
        pk: column.pk,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const indexes = sqlite
      .query<{ name: string; unique: number }, []>(
        `PRAGMA index_list("${name}")`,
      )
      .all()
      .map((index) => ({
        name: index.name.startsWith('sqlite_autoindex') ? 'auto' : index.name,
        unique: index.unique,
        columns: sqlite
          .query<{ name: string }, []>(`PRAGMA index_info("${index.name}")`)
          .all()
          .map((column) => column.name),
      }))
      .sort((a, b) =>
        `${a.name}${a.columns}`.localeCompare(`${b.name}${b.columns}`),
      )
    const foreignKeys = sqlite
      .query<
        { table: string; from: string; to: string; on_delete: string },
        []
      >(`PRAGMA foreign_key_list("${name}")`)
      .all()
      .map((key) => ({
        table: key.table,
        from: key.from,
        to: key.to,
        onDelete: key.on_delete,
      }))
    tables[name] = { columns, indexes, foreignKeys }
  }
  return {
    objects: objects.map((o) => `${o.type}:${o.name}:${o.tbl_name}`),
    tables,
  }
}

function appliedMigrationCount(sqlite: BunDatabase): number {
  return (
    sqlite
      .query<{ count: number }, []>(
        'SELECT count(*) AS count FROM __drizzle_migrations',
      )
      .get()?.count ?? 0
  )
}

/** Full-text search has to work, not just exist: the triggers feed it. */
function expectMemorySearchWorks(sqlite: BunDatabase): void {
  sqlite.exec(
    "INSERT INTO memory_notes (id, text, created_at, updated_at, scope) VALUES ('n1', 'prefers aisle seats', 1, 1, 'example.com')",
  )
  const hits = sqlite
    .query<{ rowid: number }, []>(
      "SELECT rowid FROM memory_notes_fts WHERE memory_notes_fts MATCH 'aisle'",
    )
    .all()
  expect(hits).toHaveLength(1)
}

/** Browsing memory's FTS index is fed by triggers too (0020). */
function expectBrowsingSearchWorks(sqlite: BunDatabase): void {
  sqlite.exec(
    "INSERT INTO browsing_pages (id, url, host, title, content, visited_at, created_at, updated_at) VALUES ('p1', 'https://example.com/a', 'example.com', 'Sourdough guide', 'hydration and starter', 1, 1, 1)",
  )
  sqlite.exec(
    "UPDATE browsing_pages SET content = 'levain timing' WHERE id = 'p1'",
  )
  const match = (term: string) =>
    sqlite
      .query<{ rowid: number }, []>(
        `SELECT rowid FROM browsing_pages_fts WHERE browsing_pages_fts MATCH '${term}'`,
      )
      .all()
  expect(match('sourdough')).toHaveLength(1)
  expect(match('levain')).toHaveLength(1)
  expect(match('hydration')).toHaveLength(0)
}

describe('no-migrations bootstrap matches the migrated schema', () => {
  it('on an empty database', () => {
    const reference = snapshot(migratedDb())
    const bootstrapped = bootstrap(join(mkTempDir(), 'fresh.sqlite'))

    expect(snapshot(bootstrapped)).toEqual(reference)
    expect(appliedMigrationCount(bootstrapped)).toBe(journal.entries.length)
    expectMemorySearchWorks(bootstrapped)
    expectBrowsingSearchWorks(bootstrapped)
  })

  it('on a database the real migrations built up to 0019', () => {
    const reference = snapshot(migratedDb())
    const dbPath = join(mkTempDir(), 'pre-0020.sqlite')
    open(dbPath, migrationsUpTo('0019_petite_nova')).close()
    openHandles.pop()

    const bootstrapped = bootstrap(dbPath)

    expect(snapshot(bootstrapped)).toEqual(reference)
    expect(appliedMigrationCount(bootstrapped)).toBe(journal.entries.length)
    expectBrowsingSearchWorks(bootstrapped)
  })

  it('migrates a 0019 database forward to 0020 with working page search', () => {
    const reference = snapshot(migratedDb())
    const dbPath = join(mkTempDir(), 'upgrade-0020.sqlite')
    open(dbPath, migrationsUpTo('0019_petite_nova')).close()
    openHandles.pop()

    const upgraded = open(dbPath, sourceMigrationsDir)

    expect(snapshot(upgraded)).toEqual(reference)
    expect(appliedMigrationCount(upgraded)).toBe(journal.entries.length)
    expectBrowsingSearchWorks(upgraded)
  })

  it('on a database the real migrations built up to 0018', () => {
    const reference = snapshot(migratedDb())
    const dbPath = join(mkTempDir(), 'pre-0019.sqlite')
    open(dbPath, migrationsUpTo('0018_certain_blink')).close()
    openHandles.pop()

    const bootstrapped = bootstrap(dbPath)

    expect(snapshot(bootstrapped)).toEqual(reference)
    expect(appliedMigrationCount(bootstrapped)).toBe(journal.entries.length)
    expect(() =>
      bootstrapped
        .query('SELECT max_retries, notify_on_failure FROM scheduled_jobs')
        .all(),
    ).not.toThrow()
    expectMemorySearchWorks(bootstrapped)
  })

  it('on a database the real migrations built up to 0015', () => {
    const reference = snapshot(migratedDb())
    const dbPath = join(mkTempDir(), 'pre-0016.sqlite')
    open(dbPath, migrationsUpTo('0015_round_mystique')).close()
    openHandles.pop()

    expect(snapshot(bootstrap(dbPath))).toEqual(reference)
  })

  it('repairs a database an earlier bootstrap left without the 0016/0017/0020 tables', () => {
    const reference = snapshot(migratedDb())
    const dbPath = join(mkTempDir(), 'old-bootstrap.sqlite')
    const first = bootstrap(dbPath)
    for (const table of [
      'memory_notes_fts',
      'conversation_summaries_fts',
      'memory_settings',
      'memory_notes',
      'conversation_summaries',
      'remote_settings',
      'remote_devices',
      'browsing_pages_fts',
      'browsing_pages',
      'browsing_memory_settings',
    ]) {
      first.exec(`DROP TABLE ${table}`)
    }
    first.close()
    openHandles.pop()

    const repaired = bootstrap(dbPath)

    expect(snapshot(repaired)).toEqual(reference)
    expect(appliedMigrationCount(repaired)).toBe(journal.entries.length)
  })

  it('creates every table and column the Drizzle schema declares', () => {
    const sqlite = bootstrap(join(mkTempDir(), 'declared.sqlite'))
    const tables = Object.values(schema).filter((value) =>
      is(value, SQLiteTable),
    ) as SQLiteTable[]
    expect(tables.length).toBeGreaterThan(5)

    for (const table of tables) {
      const config = getTableConfig(table)
      const columns = sqlite
        .query<{ name: string }, []>(`PRAGMA table_info("${config.name}")`)
        .all()
        .map((column) => column.name)
      expect({ table: config.name, columns: columns.sort() }).toEqual({
        table: config.name,
        columns: config.columns.map((column) => column.name).sort(),
      })
    }
  })
})
