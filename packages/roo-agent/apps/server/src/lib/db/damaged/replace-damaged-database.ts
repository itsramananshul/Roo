/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Replaces a damaged database while Roo starts.
 *
 *   quick look ──► full check ──► copy ──► full check of the copy
 *                                                  │
 *   tell the user ◄── open it ◄── swap files ◄── fill a new one from the copy
 *
 * Whenever SQLite finds nothing wrong, the file stays. The damaged file and its
 * log are only read, and moved when the new database is finished. Until that
 * moment any failure leaves everything as it was.
 */

import { Database } from 'bun:sqlite'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { ReplacedDatabaseNotice } from '@roo/shared/types/database-notice'
import { logger } from '../../logger'
import { trackStatements } from '../statements'
import {
  isDamaged,
  isDamageError,
  isEmptied,
  isRefused,
  looksDamaged,
  mayComeFromDamage,
  openForReading,
  USUAL_LAYOUT,
} from './damage-check'
import { isOpenElsewhere } from './in-use'
import { hasLostLog } from './lost-log'
import { noticePath } from './notice'
import { PageReader, type Schema } from './page-reader'
import { countRows, type Patience, salvage } from './salvage'
import { hasRoomFor, newestMigration } from './salvage-tables'
import {
  COMPANIONS,
  fingerprint,
  finishSwap,
  InUseError,
  keptPath,
  linkTarget,
  readPlan,
  realFile,
  type SwapPlan,
  swapFiles,
} from './swap-files'

/** Bringing data over ends when this long nothing more was found. */
const NO_PROGRESS_MS = 15_000
/**
 * The browser ends a server that does not answer within 30 seconds. After
 * being ended twice, the third try takes only this long, chats first.
 */
const LAST_TRY_MS = 15_000
const PATIENT_TRIES = 2
/** How long to wait for another Roo that is replacing the same file. */
const OTHER_REPAIR_WAIT_MS = 20_000
const LOCK_RETRY_MS = 50

export interface ReplaceOptions {
  dbPath: string
  /** Roo stored data here before, so an empty file is not a first start. */
  usedBefore?: boolean
  /** When each migration this Roo knows was made, oldest first. */
  migrationTimes: number[]
  /** Creates Roo's tables as they were after the given migration (or all). */
  createTables: (sqlite: Database, upTo: number | null) => void
  /** Creates the same tables the other way, for their column order. */
  createTablesOtherWay: (sqlite: Database) => void
}

/**
 * Does nothing for a healthy database. Returns true when a new one is in place
 * that `finishReplacement` must be told about once it is open. Throws when the
 * file is damaged and can't be replaced, with everything left as it was.
 *
 * `openingError` is why opening it just failed, when that was already tried.
 */
export function replaceIfDamaged(
  options: ReplaceOptions,
  openingError?: unknown,
): boolean {
  if (openingError && !mayComeFromDamage(openingError)) return false
  // SQLite looks for the log next to the link there, not next to the file.
  if (process.platform === 'win32' && linkTarget(options.dbPath)) return false

  const dbPath = realFile(options.dbPath)
  const files = workFiles(dbPath)
  const suspected = existsSync(files.suspicion)
  const unfinished = existsSync(files.plan) || existsSync(files.work)
  const inTheWay = !!openingError || needsReplacing(dbPath, options)
  if (!inTheWay && !suspected && !unfinished) return false

  const release = takeRepairLock(files.lock)
  if (!release) {
    const message = 'Another Roo is replacing the damaged database'
    if (inTheWay || existsSync(files.plan)) throw new Error(message)
    logger.warn(`${message}, or its folder is read-only`)
    return false
  }
  try {
    const plan = readPlan(files.plan)
    if (plan) {
      if (finishSwap(plan)) return true
      rmSync(files.plan, { force: true })
    }
    // Removed before the check: if checking a huge file is cut off, the next
    // start must open normally instead of trying the same again.
    rmSync(files.suspicion, { force: true })
    return replaceNow({ ...options, dbPath }, openingError)
  } catch (error) {
    if (existsSync(files.plan)) {
      throw new Error(
        `The rescued database is ready but could not be put in place; Roo tries again at its next start: ${errorText(error)}`,
        { cause: error },
      )
    }
    const inUse = error instanceof InUseError
    // Roo cannot start with this file. Without that, it starts as usual and
    // looks again later.
    if (inTheWay && !inUse) {
      throw new Error(
        `The database is damaged and could not be replaced: ${errorText(error)}`,
        { cause: error },
      )
    }
    logger.warn('The damaged database was left as it is', {
      reason: inUse ? 'another Roo has it open' : errorText(error),
    })
    if (suspected) noteSuspicion(dbPath)
    return false
  } finally {
    release()
  }
}

/** A file that can't be read right now is not a damaged one. */
function needsReplacing(dbPath: string, options: ReplaceOptions): boolean {
  try {
    return isEmptied(dbPath, options.usedBefore) || looksDamaged(dbPath)
  } catch (error) {
    logger.warn('Could not check the database for damage', {
      error: errorText(error),
    })
    return false
  }
}

/**
 * Called with the new database open: from here on it is the real one. What the
 * user is told comes from what it holds now.
 */
export function finishReplacement(options: {
  dbPath: string
  sqlite: Database
}): void {
  const { sqlite } = options
  const files = workFiles(realFile(options.dbPath))
  const plan = readPlan(files.plan)
  if (!plan) return
  let notice = plan.notice
  try {
    // An older Roo started in between and made a database of its own. That one
    // stays, and gets the rescued rows it does not have.
    if (existsSync(plan.replacement.from)) {
      try {
        fillDatabase(sqlite, plan.replacement.from, patience(null))
      } finally {
        sqlite.exec('PRAGMA foreign_keys = ON')
      }
    }
    notice = { ...notice, chats: countRows(sqlite, 'conversations') }
    writeFileSync(noticePath(dirname(options.dbPath)), JSON.stringify(notice))
    rmSync(files.plan, { force: true })
    rmSync(files.work, { recursive: true, force: true })
  } catch (error) {
    // The plan is still there, so the next start tells the user.
    logger.warn('Could not finish replacing the damaged database', {
      error: errorText(error),
    })
  }
  logger.warn('Damaged database set aside and replaced', { ...notice })
}

/**
 * Remembers that a query met damage while Roo was running, for the next start.
 * The open database is left alone: moving it now would lose what the running
 * chats still write.
 */
export function noteDamage(dbPath: string, error: unknown): void {
  if (isDamageError(error)) noteForNextStart(dbPath, errorText(error))
}

/** The same for a reason SQLite itself does not call damage. */
export function noteForNextStart(path: string, reason: string): void {
  const dbPath = realFile(path)
  if (existsSync(workFiles(dbPath).suspicion)) return
  logger.error('The database may be damaged; Roo checks it at its next start', {
    dbPath,
    reason,
  })
  noteSuspicion(dbPath)
}

function noteSuspicion(dbPath: string): void {
  try {
    writeFileSync(workFiles(dbPath).suspicion, new Date().toISOString())
  } catch {
    // The failed query is reported by its caller; this is only a reminder.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function workFiles(dbPath: string) {
  const work = `${dbPath}.replace-work`
  return {
    suspicion: `${dbPath}.check-at-start`,
    plan: `${dbPath}.replace-plan.json`,
    lock: `${dbPath}.replace-lock`,
    work,
    copy: join(work, 'copy.sqlite'),
    /** Which file the finished copy is of. */
    copyOf: join(work, 'copy-of'),
    fresh: join(work, 'new.sqlite'),
    tries: join(work, 'tries'),
  }
}

/** True when the database was damaged and a new one is in its place. */
function replaceNow(options: ReplaceOptions, openingError: unknown): boolean {
  const { dbPath } = options
  const files = workFiles(dbPath)
  const emptied = isEmptied(dbPath, options.usedBefore)
  const before = fingerprint(dbPath)
  const newest = options.migrationTimes.at(-1) ?? 0
  try {
    const isCertain = emptied || isRefused(dbPath, openingError, newest)
    if (!isCertain && !isDamaged(dbPath, newest)) {
      logger.warn('The database was checked and is fine')
      return false
    }
    if (isOpenElsewhere(dbPath)) throw new InUseError()
    mkdirSync(files.work, { recursive: true, mode: 0o700 })
    copyDatabase(dbPath, before)
    // Judged again away from other programs, which could have been writing.
    if (fingerprint(dbPath) !== before) throw new InUseError()
    if (!isCertain && !isDamaged(files.copy, newest)) {
      logger.warn('The database looked damaged but is fine; left as it is')
      return false
    }
    logger.error('The database is damaged; bringing its data into a new one', {
      dbPath,
    })
    const tries = readTries(files.tries) + 1
    writeFileSync(files.tries, String(tries))
    const result = fillNewDatabase(options, {
      savedAt: lastWritten(dbPath),
      patience: patience(tries > PATIENT_TRIES ? LAST_TRY_MS : null),
    })
    // The other Roo may have opened it while the data was copied.
    if (isOpenElsewhere(dbPath) || fingerprint(dbPath) !== before) {
      throw new InUseError()
    }

    const kept = keptPath(dbPath)
    const plan: SwapPlan = {
      moves: [...COMPANIONS, '']
        .filter((end) => existsSync(dbPath + end))
        .map((end) => ({ from: dbPath + end, to: kept + end })),
      replacement: { from: files.fresh, to: dbPath },
      fingerprint: before,
      notice: {
        kind: 'replaced',
        id: crypto.randomUUID(),
        keptFile: kept,
        ...result,
      },
    }
    swapFiles(plan, files.plan)
    return true
  } finally {
    // The rescued data stays until the new database is in place and open.
    if (!existsSync(files.plan)) {
      rmSync(files.work, { recursive: true, force: true })
    }
  }
}

function fillNewDatabase(
  options: ReplaceOptions,
  limits: { savedAt: number; patience: Patience },
): Pick<ReplacedDatabaseNotice, 'chats' | 'cutShort' | 'complete'> {
  const { copy, fresh } = workFiles(options.dbPath)
  for (const end of ['', ...COMPANIONS]) rmSync(fresh + end, { force: true })
  const target = trackStatements(new Database(fresh))
  const otherLayout = trackStatements(new Database(':memory:'))
  try {
    options.createTablesOtherWay(otherLayout)
    const result = fillDatabase(target, copy, limits.patience, {
      savedAt: limits.savedAt,
      hadHole: hasLostLog(options.dbPath),
      otherLayout,
      // Tables first as the old version had them; opening the new file normally
      // then runs the remaining migrations over the rows as well.
      createTables: (reader, schema) =>
        options.createTables(target, versionOf(options, reader, schema)),
    })
    target.close()
    // As private as the old one; its log gets the same from SQLite.
    chmodSync(fresh, statSync(options.dbPath).mode)
    if (isDamaged(fresh, options.migrationTimes.at(-1) ?? 0)) {
      throw new Error('The new database could not be written correctly.')
    }
    return result
  } finally {
    otherLayout.close()
    target.close()
  }
}

/** The newest changes are in the log, and the file can be days older. */
function lastWritten(dbPath: string): number {
  const times = [dbPath, `${dbPath}-wal`].map(
    (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0,
  )
  return Math.round(Math.max(...times))
}

/** Brings the rows of the file at `from` into `target`. */
function fillDatabase(
  target: Database,
  from: string,
  patience: Patience,
  options: {
    savedAt?: number
    hadHole?: boolean
    otherLayout?: Database
    createTables?: (reader: PageReader, schema: Schema) => void
  } = {},
) {
  const reader = new PageReader(from, USUAL_LAYOUT, options.hadHole)
  const shown = openIfReadable(from)
  try {
    const schema = reader.readSchema()
    options.createTables?.(reader, schema)
    return salvage({
      shown,
      reader,
      schema,
      target,
      otherLayout: options.otherLayout ?? target,
      savedAt: options.savedAt ?? Date.now(),
      patience,
    })
  } finally {
    shown?.close()
    reader.close()
  }
}

/** The file as SQLite sees it, or null when it can't even list the tables. */
function openIfReadable(dbPath: string): Database | null {
  if (statSync(dbPath).size === 0) return null
  const sqlite = openForReading(dbPath)
  try {
    sqlite.exec('SELECT count(*) FROM sqlite_master')
    return sqlite
  } catch (error) {
    sqlite.close()
    if (isDamageError(error)) return null
    throw error
  }
}

/** The migration the damaged database was at; null for the newest. */
function versionOf(
  options: ReplaceOptions,
  reader: PageReader,
  schema: Schema,
): number | null {
  const { migrationTimes, createTables } = options
  const recorded = newestMigration(reader, schema)
  if (recorded !== null && recorded > (migrationTimes.at(-1) ?? recorded)) {
    throw new Error('It was written by a newer version of Roo.')
  }
  // The list of migrations can be damaged too. Then the tables tell.
  const candidates = [recorded, null, ...migrationTimes.toReversed()]
  const fits = (upTo: number | null) => {
    const empty = trackStatements(new Database(':memory:'))
    try {
      createTables(empty, upTo)
      return hasRoomFor(empty, schema)
    } finally {
      empty.close()
    }
  }
  return candidates.find(fits) ?? null
}

function patience(totalMs: number | null): Patience {
  const end = totalMs === null ? Number.POSITIVE_INFINITY : now() + totalMs
  let last = now()
  return {
    progress: () => {
      last = now()
    },
    isOver: () => now() > Math.min(end, last + NO_PROGRESS_MS),
  }
}

function now(): number {
  return performance.now()
}

function readTries(path: string): number {
  return existsSync(path) ? Number(readFileSync(path, 'utf8')) || 0 : 0
}

/**
 * Copies the damaged files into the work folder. A finished copy is used again
 * when the start was cut off after it, so a slow disk does not start over.
 */
function copyDatabase(dbPath: string, fingerprintNow: string): void {
  const { copy, copyOf } = workFiles(dbPath)
  if (existsSync(copyOf) && readFileSync(copyOf, 'utf8') === fingerprintNow) {
    return
  }
  rmSync(copyOf, { force: true })
  for (const end of ['', ...COMPANIONS]) {
    rmSync(copy + end, { force: true })
    if (end === '-shm' || !existsSync(dbPath + end)) continue
    // Cloned where the file system can, so a large file costs no time there.
    copyFileSync(dbPath + end, copy + end, fsConstants.COPYFILE_FICLONE)
  }
  writeFileSync(copyOf, fingerprintNow)
}

/**
 * Lets one Roo at a time replace the file. The lock is SQLite's own, so the
 * system frees it even when the process is killed. Null when it stays taken.
 */
function takeRepairLock(path: string): (() => void) | null {
  const giveUpAt = now() + OTHER_REPAIR_WAIT_MS
  while (now() < giveUpAt) {
    let lock: Database | undefined
    try {
      lock = trackStatements(new Database(path))
      lock.exec(`PRAGMA busy_timeout = ${OTHER_REPAIR_WAIT_MS}`)
      lock.exec('BEGIN EXCLUSIVE')
      // Fails when the Roo before this one has deleted the file meanwhile.
      lock.exec('PRAGMA user_version = 1')
      return () => releaseLock(lock, path)
    } catch (error) {
      lock?.close()
      const { code } = error as { code?: string }
      if (!/DBMOVED|IOERR/.test(code ?? '')) return null
      Bun.sleepSync(LOCK_RETRY_MS)
    }
  }
  return null
}

function releaseLock(lock: Database | undefined, path: string): void {
  lock?.close()
  try {
    rmSync(path, { force: true })
  } catch {
    // Windows: another Roo is waiting for it, and will delete it.
  }
}
