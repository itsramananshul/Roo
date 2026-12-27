/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Decides whether a database file is really damaged.
 *
 * SQLite is the judge. Replacing a healthy database would look like losing
 * everything, so a file SQLite opens and finds nothing wrong with is never
 * damaged, whatever its log looks like. A locked file, a full disk, missing
 * permission, a read error, a failed migration and a file from a newer version
 * are not damage either. Nothing here writes.
 */

import { constants, Database } from 'bun:sqlite'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { trackStatements } from '../statements'
import { PageReader } from './page-reader'
import { isPageSize, readWal } from './wal-file'

/** What Roo's databases look like when the damaged one can't say. */
export const USUAL_LAYOUT = { pageSize: 4096, reservedBytes: 0 }

/** Highest file format version this SQLite knows; a higher one is newer. */
const NEWEST_FORMAT = 2

/** SQLite errors that say nothing about the content of the file. */
const OUTSIDE_CAUSES =
  /^SQLITE_(BUSY|LOCKED|FULL|CANTOPEN|READONLY|IOERR|PERM|AUTH|NOMEM|INTERRUPT)/

/**
 * Lines of the full check that are about the file. Others are about a value a
 * rule would not allow today, or about a search index that can be rebuilt.
 */
const FILE_IS_WRONG =
  /\*\*\* in database|missing from index|wrong # of entries in index|non-unique entry in index/

function sqliteCode(error: unknown): string | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const code = (cause as { code?: unknown }).code
    if (typeof code === 'string' && code.startsWith('SQLITE_')) return code
  }
  return null
}

/** True for the two SQLite errors that say the file's content is wrong. */
export function isDamageError(error: unknown): boolean {
  const code = sqliteCode(error)
  // The _VTAB kind is about a search index, which is not the file itself.
  if (code === null || code === 'SQLITE_CORRUPT_VTAB') return false
  return /^SQLITE_(CORRUPT|NOTADB)/.test(code)
}

/** True when an error can be the result of damage SQLite did not name. */
export function mayComeFromDamage(error: unknown): boolean {
  const code = sqliteCode(error)
  return code !== null && !OUTSIDE_CAUSES.test(code)
}

/**
 * True when the file has no content although it had some. SQLite calls that a
 * new database, and deletes its log together with the last chats.
 */
export function isEmptied(dbPath: string, usedBefore = false): boolean {
  if (statSync(dbPath, { throwIfNoEntry: false })?.size !== 0) return false
  const logged = readWal(`${dbPath}-wal`, USUAL_LAYOUT.pageSize)
  return usedBefore || (logged?.pages.size ?? 0) > 0
}

/**
 * A quick look at what Roo reads first: the list of tables and the list of
 * migrations. Damage there would stop the start, or run a migration twice.
 */
export function looksDamaged(dbPath: string): boolean {
  if (!statSync(dbPath, { throwIfNoEntry: false })?.size) return false
  try {
    return withDatabase(dbPath, (sqlite) => {
      const names = readAll<{ name: string }>(
        sqlite,
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      ).map((row) => row.name)
      const first = ['sqlite_master', '__drizzle_migrations']
      return first
        .filter((name) => name === 'sqlite_master' || names.includes(name))
        .some((name) => findsDamage(sqlite, `quick_check('${name}')`))
    })
  } catch (error) {
    if (isDamageError(error)) return true
    throw error
  }
}

/**
 * SQLite's own full check. Reads the whole file, so only on suspicion.
 * `newestMigration` is when the last migration this Roo knows was made.
 */
export function isDamaged(dbPath: string, newestMigration: number): boolean {
  try {
    return withDatabase(dbPath, (sqlite) =>
      findsDamage(sqlite, 'integrity_check(100)'),
    )
  } catch (error) {
    if (isDamageError(error)) {
      return !isFromNewerVersion(dbPath, error, newestMigration)
    }
    if (isBrokenSearchIndex(error)) return true
    throw error
  }
}

/**
 * True when SQLite refused to open the file because its table definitions
 * contradict each other. It does so only when it may write, so the full check,
 * which only reads, can still call such a file fine.
 */
export function isRefused(
  dbPath: string,
  openingError: unknown,
  newestMigration: number,
): boolean {
  return (
    isDamageError(openingError) &&
    openingError instanceof Error &&
    openingError.message.startsWith('malformed database schema') &&
    !isFromNewerVersion(dbPath, openingError, newestMigration)
  )
}

/**
 * A search index too broken for the check, which then stops and says nothing of
 * the rest. One from a newer version has a higher number than expected.
 */
function isBrokenSearchIndex(error: unknown): boolean {
  if (sqliteCode(error) === 'SQLITE_CORRUPT_VTAB') return true
  const message = error instanceof Error ? error.message : ''
  const format = /fts5 file format \(found (\d+), expected (\d+)/.exec(message)
  return format !== null && Number(format[1]) < Number(format[2])
}

function findsDamage(sqlite: Database, check: string): boolean {
  return readAll<Record<string, string>>(sqlite, `PRAGMA ${check}`)
    .flatMap((row) => Object.values(row))
    .some((line) => FILE_IS_WRONG.test(line))
}

/** Finished before the file is closed: Windows can't move one still in use. */
function readAll<Row>(sqlite: Database, sql: string): Row[] {
  const statement = sqlite.prepare<Row, []>(sql)
  try {
    return statement.all()
  } finally {
    statement.finalize()
  }
}

function withDatabase<T>(dbPath: string, use: (sqlite: Database) => T): T {
  const sqlite = openForReading(dbPath)
  try {
    return use(sqlite)
  } finally {
    sqlite.close()
  }
}

/**
 * Opens a database without ever writing to it. Without a log, SQLite would
 * want to create one, which a read-only connection can't, so it is told that
 * nothing changes the file. An unfinished write in a journal must be undone
 * before the file can be judged; SQLite then refuses, which is not damage.
 */
export function openForReading(dbPath: string): Database {
  const exists = (end: string) =>
    statSync(dbPath + end, { throwIfNoEntry: false }) !== undefined
  if (exists('-wal') || exists('-journal')) {
    return trackStatements(new Database(dbPath, { readonly: true }))
  }
  return trackStatements(
    new Database(
      `${pathToFileURL(dbPath).href}?immutable=1`,
      constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
    ),
  )
}

/** SQLite calls some things damage that a newer SQLite would understand. */
function isFromNewerVersion(
  dbPath: string,
  error: unknown,
  newestMigration: number,
): boolean {
  if (hasNewerFormat(dbPath)) return true
  const message = error instanceof Error ? error.message : ''
  // Without a reason, or with a table that is not there, it is not about words
  // this version does not know: the list contradicts itself.
  const isUnknown = /^malformed database schema \(.*\) - (?!no such table)/
  return isUnknown.test(message) && mayHaveNewerSchema(dbPath, newestMigration)
}

function hasNewerFormat(dbPath: string): boolean {
  const header = Buffer.alloc(100)
  const file = openSync(dbPath, 'r')
  try {
    readSync(file, header, 0, header.length, 0)
  } finally {
    closeSync(file)
  }
  const stored = header.readUInt16BE(16)
  return (
    header.toString('latin1', 0, 16) === 'SQLite format 3\0' &&
    isPageSize(stored === 1 ? 65536 : stored) &&
    Math.max(header[18], header[19]) === NEWEST_FORMAT + 1
  )
}

/**
 * A newer Roo changes tables only with a migration, and lists it in the file.
 * So words this version does not know are damage when the list can be read and
 * has nothing newer. Without the list, the definitions must at least be text.
 */
function mayHaveNewerSchema(dbPath: string, newestMigration: number): boolean {
  const reader = new PageReader(dbPath, USUAL_LAYOUT)
  try {
    const schema = reader.readSchema()
    const isText = schema.entries.every(({ sql }) =>
      /^(CREATE [\t\n\r -~\u00a0-\uffff]*)?$/.test(sql),
    )
    if (!schema.whole || !isText) return false
    const list = schema.entries.find(
      ({ name }) => name === '__drizzle_migrations',
    )
    if (!list) return true
    const { leaves, whole } = reader.tablePages(list.rootPage)
    const times = leaves
      .flatMap((leaf) => [...reader.rows(leaf)])
      .map((row) => row.read()?.[2])
    const areKnown = times.every(
      (time) => typeof time === 'number' && time <= newestMigration,
    )
    return !whole || times.length === 0 || !areKnown
  } finally {
    reader.close()
  }
}
