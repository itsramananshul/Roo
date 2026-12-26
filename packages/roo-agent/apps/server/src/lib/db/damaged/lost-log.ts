/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import {
  copyFileSync,
  constants as fsConstants,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { logger } from '../../logger'
import { USUAL_LAYOUT } from './damage-check'
import { realFile } from './swap-files'
import { readWal } from './wal-file'

/** SQLite keeps its log around 4 MB; a huge one is not worth a slow start. */
const LARGEST_LOG = 64 * 1024 * 1024

/**
 * SQLite goes on without the part of its log that lies behind a damaged spot,
 * and overwrites it. The database is healthy then, so nothing is replaced and
 * nobody is told, but a copy of that log stays next to it. Each is kept once.
 */
export function keepLostLog(path: string): void {
  const dbPath = realFile(path)
  const logPath = `${dbPath}-wal`
  try {
    const size = statSync(logPath, { throwIfNoEntry: false })?.size ?? 0
    if (size === 0 || size > LARGEST_LOG) return
    const log = readWal(logPath, USUAL_LAYOUT.pageSize)
    if (!log?.losesTransactions) return

    const folder = dirname(dbPath)
    const name = `${lostLogStart(dbPath)}${log.endId}${extname(dbPath)}-wal`
    if (readdirSync(folder).includes(name)) return
    const partial = join(folder, `${name}.part`)
    try {
      copyFileSync(logPath, partial, fsConstants.COPYFILE_FICLONE)
      renameSync(partial, join(folder, name))
    } finally {
      rmSync(partial, { force: true })
    }
    logger.warn('A part of the database log is unreadable; kept a copy of it', {
      name,
    })
  } catch (error) {
    // Only a precaution; the start goes on.
    logger.warn('Could not keep a copy of the damaged database log', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** True when a log of this database had a hole at some time. */
export function hasLostLog(dbPath: string): boolean {
  const start = lostLogStart(dbPath)
  return readdirSync(dirname(dbPath)).some((name) => name.startsWith(start))
}

function lostLogStart(dbPath: string): string {
  return `${basename(dbPath, extname(dbPath))}-lost-log-`
}
