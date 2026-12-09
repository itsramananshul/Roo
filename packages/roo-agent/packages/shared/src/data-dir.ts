/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Where the server keeps its state, and the one-time move from the
 * pre-rename names (~/.browseros, browseros.sqlite) to Roo's (~/.roo,
 * roo.sqlite).
 *
 * Resolution never moves anything: it prefers the new location, and falls back
 * to the old one while the old one still holds the data (the move has not run
 * yet, failed, or was skipped because the new path belongs to something else).
 * migrateLegacyData performs the move once, at server startup, before the
 * database is opened.
 */

import { existsSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PATHS } from './constants/paths'
import { readEnv } from './env/roo-env'

type EnvSource = Record<string, string | undefined>

export interface DataDirOptions {
  /** Defaults to os.homedir(). */
  home?: string
  /** Defaults to process.env. */
  env?: EnvSource
}

export const DATA_DIR_ENV_KEY = 'ROO_DIR'

/** SQLite files that travel with the main database file. */
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

/** Returns the explicit data directory from ROO_DIR (or BROWSEROS_DIR). */
export function getDataDirOverride(
  env: EnvSource = process.env,
): string | undefined {
  return readEnv(DATA_DIR_ENV_KEY, env)?.trim() || undefined
}

/** The default data directory and its pre-rename counterpart. */
export function defaultDataDirs(options: DataDirOptions = {}): {
  current: string
  legacy: string
} {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const dev = env.NODE_ENV === 'development'
  return {
    current: join(home, dev ? PATHS.DEV_DATA_DIR_NAME : PATHS.DATA_DIR_NAME),
    legacy: join(
      home,
      dev ? PATHS.LEGACY_DEV_DATA_DIR_NAME : PATHS.LEGACY_DATA_DIR_NAME,
    ),
  }
}

/**
 * True when a directory already holds Roo server state. ~/.roo can exist for
 * unrelated reasons (other tools use that name), so existence alone does not
 * make it ours: the server always creates its db/ folder there.
 */
function holdsServerState(dir: string): boolean {
  return existsSync(join(dir, PATHS.DB_DIR_NAME))
}

/** Resolves the data directory without changing anything on disk. */
export function resolveDataDir(options: DataDirOptions = {}): string {
  const override = getDataDirOverride(options.env)
  if (override) return override
  const { current, legacy } = defaultDataDirs(options)
  if (holdsServerState(current)) return current
  if (existsSync(legacy)) return legacy
  return current
}

/**
 * Every directory that may hold server state: the one in use plus the default
 * and pre-rename default locations. File tools refuse to read inside any of
 * them, so a leftover ~/.browseros stays as private as the live directory.
 */
export function stateDirs(options: DataDirOptions = {}): string[] {
  const { current, legacy } = defaultDataDirs(options)
  return [...new Set([resolveDataDir(options), current, legacy])]
}

/** Resolves the database file inside a data directory, preferring roo.sqlite. */
export function resolveDbPath(dataDir: string): string {
  const dbDir = join(dataDir, PATHS.DB_DIR_NAME)
  const current = join(dbDir, PATHS.DB_FILE_NAME)
  const legacy = join(dbDir, PATHS.LEGACY_DB_FILE_NAME)
  if (existsSync(current)) return current
  if (existsSync(legacy)) return legacy
  return current
}

export interface DataMigrationReport {
  /** The data directory to use after the migration. */
  dataDir: string
  /** The database file to open after the migration. */
  dbPath: string
  /** Every rename that happened, in order. */
  moved: Array<{ from: string; to: string }>
  /** Conditions that left something at its old name. */
  warnings: string[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function migrateDataDir(
  options: DataDirOptions,
  report: DataMigrationReport,
): void {
  if (getDataDirOverride(options.env)) return
  const { current, legacy } = defaultDataDirs(options)
  if (!existsSync(legacy)) return

  if (!existsSync(current)) {
    try {
      // Same volume (both live in the home directory), so this is atomic.
      renameSync(legacy, current)
      report.moved.push({ from: legacy, to: current })
    } catch (error) {
      report.warnings.push(
        `Could not move ${legacy} to ${current} (${errorMessage(error)}); using ${legacy}.`,
      )
    }
    return
  }

  report.warnings.push(
    holdsServerState(current)
      ? `Both ${current} and ${legacy} exist; using ${current} and leaving ${legacy} untouched.`
      : `${current} exists but holds no Roo server state; using ${legacy} so its data is not stranded.`,
  )
}

function migrateDbFile(dataDir: string, report: DataMigrationReport): void {
  const dbDir = join(dataDir, PATHS.DB_DIR_NAME)
  const current = join(dbDir, PATHS.DB_FILE_NAME)
  const legacy = join(dbDir, PATHS.LEGACY_DB_FILE_NAME)
  if (!existsSync(legacy)) return
  if (existsSync(current)) {
    report.warnings.push(
      `Both ${current} and ${legacy} exist; using ${current} and leaving ${legacy} untouched.`,
    )
    return
  }

  // Move the write-ahead log and friends first. If this stops part way, the
  // main file is still at its old name, so the next start resolves the old
  // file and retries; moving the main file first could strand unflushed WAL
  // pages under a name SQLite no longer looks for.
  const movedSidecars: Array<{ from: string; to: string }> = []
  try {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const from = `${legacy}${suffix}`
      if (!existsSync(from)) continue
      const to = `${current}${suffix}`
      renameSync(from, to)
      movedSidecars.push({ from, to })
    }
    renameSync(legacy, current)
    report.moved.push(...movedSidecars, { from: legacy, to: current })
  } catch (error) {
    for (const { from, to } of movedSidecars.reverse()) {
      try {
        renameSync(to, from)
      } catch {
        // Leave it; the warning below names the database being used.
      }
    }
    report.warnings.push(
      `Could not rename ${legacy} to ${current} (${errorMessage(error)}); using ${legacy}.`,
    )
  }
}

/**
 * Moves the pre-rename data directory and database file to Roo's names, once.
 * Safe to call on every start: when nothing is left at the old names it only
 * resolves the paths. Never throws for a failed rename; the old paths stay in
 * use and the report says why.
 */
export function migrateLegacyData(
  options: DataDirOptions = {},
): DataMigrationReport {
  const report: DataMigrationReport = {
    dataDir: '',
    dbPath: '',
    moved: [],
    warnings: [],
  }
  migrateDataDir(options, report)
  report.dataDir = resolveDataDir(options)
  migrateDbFile(report.dataDir, report)
  report.dbPath = resolveDbPath(report.dataDir)
  return report
}
