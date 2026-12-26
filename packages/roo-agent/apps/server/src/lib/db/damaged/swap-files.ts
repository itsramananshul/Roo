/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Sets a damaged database aside and puts the new one in its place.
 *
 * The moves are written down first, so a start that is cut off, or a move
 * Windows refuses, is completed by the next start. The rescued file is never
 * deleted here, only moved.
 */

import {
  existsSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { ReplacedDatabaseNotice } from '@roo/shared/types/database-notice'

/** Virus scanners hold a file for a moment on Windows. */
const MOVE_ATTEMPTS = 10
const MOVE_RETRY_MS = 100
/** A database is these files together; the log goes first (see swapFiles). */
export const COMPANIONS = ['-wal', '-shm', '-journal'] as const

interface Move {
  from: string
  to: string
}

/** The written-down plan of the final moves. */
export interface SwapPlan {
  /** The damaged files; the main one is last. */
  moves: Move[]
  replacement: Move
  /** What the damaged file looked like when the plan was made. */
  fingerprint: string
  notice: ReplacedDatabaseNotice
}

/** Another program has the database open. */
export class InUseError extends Error {}

export function readPlan(planPath: string): SwapPlan | null {
  try {
    return JSON.parse(readFileSync(planPath, 'utf8')) as SwapPlan
  } catch (error) {
    // Usual; another Roo can also have finished it a moment ago.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Carries out a plan. The log goes before the main file: SQLite deletes a log
 * that has no database.
 */
export function swapFiles(plan: SwapPlan, planPath: string): void {
  writeFileSync(`${planPath}.new`, JSON.stringify(plan), { flush: true })
  renameSync(`${planPath}.new`, planPath)
  const done: Move[] = []
  try {
    for (const move of plan.moves) {
      moveFile(move)
      done.push(move)
    }
  } catch (error) {
    // If this fails as well, the plan stays and the next start goes on.
    for (const { from, to } of done.reverse()) moveFile({ from: to, to: from })
    rmSync(planPath, { force: true })
    // Windows says so when another program has the file open.
    throw isBusy(error) ? new InUseError() : error
  }
  moveFile(plan.replacement)
}

/** Does what an earlier start left undone. False when the plan is void. */
export function finishSwap(plan: SwapPlan): boolean {
  const { moves, replacement } = plan
  const main = moves.at(-1)
  if (!main) return false
  const nothingMoved = moves.every(({ to }) => !existsSync(to))
  // Somebody went on using the old file, so the rescued one is out of date.
  if (nothingMoved && fingerprint(main.from) !== plan.fingerprint) return false

  if (!existsSync(replacement.from) && !existsSync(replacement.to)) {
    // The rescued file is gone. The damaged one still has everything.
    for (const { from, to } of [...moves].reverse()) {
      if (existsSync(to) && !existsSync(from)) moveFile({ from: to, to: from })
    }
    return false
  }
  // Once the main file is aside, whatever is in its place is not the old one.
  if (!existsSync(main.to)) {
    for (const move of moves) {
      if (existsSync(move.from) && !existsSync(move.to)) moveFile(move)
    }
  }
  if (!existsSync(replacement.to)) moveFile(replacement)
  return true
}

function moveFile({ from, to }: Move): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (attempt === MOVE_ATTEMPTS || !isBusy(error)) throw error
      Bun.sleepSync(MOVE_RETRY_MS)
    }
  }
}

function isBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? ''
  return ['EBUSY', 'EPERM', 'EACCES'].includes(code)
}

/** Changes whenever somebody writes to the database or its log. */
export function fingerprint(dbPath: string): string {
  return [dbPath, `${dbPath}-wal`]
    .map((path) => {
      const info = statSync(path, { throwIfNoEntry: false })
      return info ? `${info.ino}:${info.size}:${info.mtimeMs}` : 'none'
    })
    .join('|')
}

/** `roo-damaged-2026-12-26-014530.sqlite`, numbered if that one exists. */
export function keptPath(dbPath: string): string {
  return datedPath(dbPath, 'damaged', extname(dbPath))
}

/** A free name next to the database that says what the file is and since when. */
export function datedPath(
  dbPath: string,
  label: string,
  extension: string,
): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const day = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())]
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad)
  const name = `${databaseName(dbPath)}-${label}-${day.join('-')}-${time.join('')}`
  for (let number = 1; ; number += 1) {
    const path = join(
      dirname(dbPath),
      `${name}${number > 1 ? `-${number}` : ''}${extension}`,
    )
    if (!['', ...COMPANIONS].some((end) => existsSync(path + end))) return path
  }
}

/** `roo` for `/data/roo.sqlite`; the files kept next to it begin so. */
export function databaseName(dbPath: string): string {
  return basename(dbPath, extname(dbPath))
}

/**
 * The file a path leads to when it is a link. The database's log lies next to
 * that file, and the link must stay a link. The file itself may be missing.
 */
export function realFile(path: string): string {
  const target = linkTarget(path)
  return target === null ? path : realFile(resolve(dirname(path), target))
}

export function linkTarget(path: string): string | null {
  try {
    return readlinkSync(path)
  } catch {
    return null
  }
}
