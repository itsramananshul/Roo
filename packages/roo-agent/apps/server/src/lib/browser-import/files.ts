/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * File access shared by the browser readers: macOS privacy errors mapped to
 * something the settings page can explain, and SQLite databases read from a
 * private copy because the other browser may be running and holding them.
 */

import { Database } from 'bun:sqlite'
import { copyFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { makeTemporaryFolder } from '@roo/shared/private-folder'
import { trackStatements } from '../db/statements'

/**
 * permission-denied: macOS refused this folder (another app's data).
 * full-disk-access-required: ~/Library/Safari, which needs Full Disk Access.
 */
export type ImportAccessProblem =
  | 'permission-denied'
  | 'full-disk-access-required'

export class ImportAccessError extends Error {
  constructor(
    readonly problem: ImportAccessProblem,
    message: string,
  ) {
    super(message)
  }
}

/** The other browser holds a file open so it can't be copied (Windows). */
export class FileInUseError extends Error {}

export function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EACCES'
}

/** Rethrows macOS privacy refusals as ImportAccessError, other errors as-is. */
export function mapAccessError(
  error: unknown,
  problem: ImportAccessProblem,
  browserName: string,
): never {
  if (isPermissionError(error)) {
    throw new ImportAccessError(
      problem,
      problem === 'full-disk-access-required'
        ? `macOS needs to give Roo Full Disk Access before it can read ${browserName}.`
        : `macOS didn't let Roo read ${browserName}'s data.`,
    )
  }
  throw error
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (isPermissionError(error)) throw error
    return false
  }
}

export async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isPermissionError(error)) throw error
    return false
  }
}

/**
 * Copies a SQLite database (plus its write-ahead log, which holds recent
 * changes while the browser runs) into a private 0700 temp folder, runs
 * `read` on the copy and removes it. The copy may hold encrypted passwords,
 * so it is deleted even when `read` throws.
 */
export async function readSqliteCopy<T>(
  source: string,
  read: (db: Database) => T,
): Promise<T> {
  const dir = await makeTemporaryFolder('import-db')
  try {
    const copy = join(dir, 'db.sqlite')
    try {
      await copyFile(source, copy)
      if (await fileExists(`${source}-wal`)) {
        await copyFile(`${source}-wal`, `${copy}-wal`)
      }
    } catch (error) {
      // Windows refuses to copy a file another program holds locked.
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EBUSY') {
        throw new FileInUseError('The browser is holding its files open.')
      }
      throw error
    }
    const db = trackStatements(new Database(copy))
    try {
      return read(db)
    } finally {
      db.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

export function isWebUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://')
}
