/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Lets one save at a time change a file, also between two running Roos that
 * share a data folder. The lock is an SQLite transaction on an empty file
 * beside the real one: the system ends it with the process, so a crash can
 * never leave the file locked. The empty lock file itself stays.
 */

import { Database } from 'bun:sqlite'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { trackStatements } from './db/statements'

const WAIT_MS = 10_000
const RETRY_MS = 20

/** Saves in this process, in the order they were asked for. */
const queues = new Map<string, Promise<unknown>>()

/**
 * Runs `work` while nobody else holds the lock of `path`. Throws without
 * running it when another process keeps the lock for longer than `waitMs`, or
 * with the reason of `signal` as soon as that aborts the wait.
 */
export function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
  waitMs = WAIT_MS,
  signal?: AbortSignal,
): Promise<T> {
  const turn = (queues.get(path) ?? Promise.resolve()).then(() =>
    runLocked(path, work, waitMs, signal),
  )
  const done = turn
    .catch(() => {})
    .then(() => {
      if (queues.get(path) === done) queues.delete(path)
    })
  queues.set(path, done)
  return turn
}

async function runLocked<T>(
  path: string,
  work: () => Promise<T>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const lock = trackStatements(new Database(`${path}.lock`))
  try {
    const giveUpAt = performance.now() + waitMs
    while (!tryLock(lock)) {
      if (performance.now() >= giveUpAt) {
        throw new Error(
          'Another open Roo is saving here. Nothing was changed; try again in a moment.',
        )
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
      signal?.throwIfAborted()
    }
    return await work()
  } finally {
    lock.close()
  }
}

function tryLock(lock: Database): boolean {
  try {
    lock.run('BEGIN IMMEDIATE')
    return true
  } catch (error) {
    const { code } = error as { code?: string }
    if (code?.startsWith('SQLITE_BUSY')) return false
    throw error
  }
}
