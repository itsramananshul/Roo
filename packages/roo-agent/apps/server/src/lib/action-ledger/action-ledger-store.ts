/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The server's action ledger: the notes `act` writes before a commit action
 * (place order, pay, send...) so a step retried after a failure, a crash or a
 * restart cannot do it twice (see @roo/browser-mcp tools/action-ledger.ts).
 *
 * Notes live in one JSON file in the data directory, which every open Roo on
 * that folder shares: each change locks the file, reads it again and replaces
 * it whole, and a "started" note is on the disk before the action runs. Notes
 * expire after ACTION_LEDGER_TTL_MS (24 hours).
 *
 * A damaged file must not read as "nothing was done": a copy is set aside, the
 * notes that can still be read are kept, and until the lost ones would have
 * expired every action without a note is in doubt (ActionNotesLostError). In
 * Full access such an action runs all the same, and act says so.
 *
 * In Full access, or once the user said yes, an action does not depend on the
 * disk (`orInMemory`): a note that cannot be saved is kept in memory and goes
 * into the file as soon as saving works again. Only a restart before that
 * forgets it.
 *
 * Only the first save that fails is waited for. Until one works again, each
 * action makes a quick try of its own, and a retry in the background saves
 * what was kept.
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, open, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type ActionLedger,
  type ActionLedgerEntry,
  type ActionLedgerStart,
  type ActionLedgerStartOptions,
  type ActionLedgerStatus,
  ActionNotesLostError,
  type ActionPlace,
  isActionLedgerEntry,
  MemoryActionLedger,
  type MemoryActionLedgerOptions,
} from '@roo/browser-mcp/tools/action-ledger'
import { getDataDir } from '../data-dir'
import { withFileLock } from '../file-lock'
import { logger } from '../logger'
import { writePrivateFile } from '../vault/secret-vault'

const ACTION_LEDGER_FILE_NAME = 'action-ledger.json'
const FILE_VERSION = 1
/** How long a save waits for another open Roo that is saving. */
const LOCK_WAIT_MS = 3_000
/** The same wait, and the one for the file, once a save has failed. */
const FAILING_WAIT_MS = 100
/** While saving fails: the time between two tries in the background. */
const RETRY_MS = 1_000

interface LedgerFile {
  version: number
  entries: ActionLedgerEntry[]
  /** Set after notes were lost: when the damaged file was last written. */
  notesLostAt?: number
}

/** How an action ended; without a status it never ran. */
interface Ending {
  callerId: string
  key: string
  status?: Exclude<ActionLedgerStatus, 'started'>
  at: number
}

interface ReadLedger {
  memory: MemoryActionLedger
  /** The text of the file, when it is damaged. */
  damaged?: string
  /** What is in `memory` but was not in the file yet. */
  unsaved: ActionLedgerEntry[]
  endings: number
}

/** A ledger persisted to `path`; see the module comment. */
export class FileActionLedger implements ActionLedger {
  /** Notes that could not be saved yet; see the module comment. */
  private readonly unsaved: MemoryActionLedger
  /** Endings the file does not have yet, oldest first. */
  private readonly endings: Ending[] = []
  /** The last change, so that two of one action cannot both miss the other. */
  private changes: Promise<unknown> = Promise.resolve()
  /** The last save that failed, until one works again. */
  private failed: { at: number; error: unknown } | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  /** The damaged text a copy was kept of while saving fails. */
  private setAside: string | undefined

  constructor(
    private readonly path: string,
    private readonly options: MemoryActionLedgerOptions = {},
  ) {
    this.unsaved = new MemoryActionLedger([], options)
  }

  async find(
    callerId: string,
    key: string,
    place?: ActionPlace,
  ): Promise<ActionLedgerEntry | undefined> {
    const { memory } = await this.read()
    return memory.find(callerId, key, place)
  }

  start(
    entry: ActionLedgerStart,
    options: ActionLedgerStartOptions = {},
  ): Promise<ActionLedgerEntry | 'in-memory' | undefined> {
    return this.inTurn((askedAt) => this.startNext(entry, options, askedAt))
  }

  /** Runs one change after the other. */
  private inTurn<T>(change: (askedAt: number) => Promise<T>): Promise<T> {
    const askedAt = performance.now()
    const changed = this.changes.then(() => change(askedAt))
    this.changes = changed.catch(() => {})
    return changed
  }

  /** Runs `work`, which saves, while no other Roo saves. */
  private async whileLocked<T>(
    askedAt: number,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    // One failed while this one waited its turn: it need not wait again.
    if (this.failed && this.failed.at >= askedAt) throw this.failed.error
    try {
      return await withFileLock(
        this.path,
        work,
        this.failed ? FAILING_WAIT_MS : LOCK_WAIT_MS,
        signal,
      )
    } catch (error) {
      // Stop ended the wait: that says nothing about saving.
      if (signal?.aborted && error === signal.reason) throw error
      if (!(error instanceof ActionNotesLostError)) this.saveFailed(error)
      throw error
    }
  }

  private saveFailed(error: unknown): void {
    if (!this.failed) {
      logger.warn('Action ledger could not be saved; trying again', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    this.failed = { at: performance.now(), error }
    this.retry ??= setTimeout(() => {
      this.retry = undefined
      // A data folder that was deleted meanwhile is not brought back.
      if (this.failed && existsSync(dirname(this.path))) void this.saveKept()
    }, RETRY_MS)
    this.retry.unref()
  }

  private async startNext(
    entry: ActionLedgerStart,
    {
      once = false,
      orInMemory = false,
      onNotesLost,
      signal,
    }: ActionLedgerStartOptions,
    askedAt: number,
  ): Promise<ActionLedgerEntry | 'in-memory' | undefined> {
    let checked = !once
    try {
      return await this.whileLocked(
        askedAt,
        async () => {
          const ledger = await this.read()
          const prior = await ledger.memory.start(entry, { once, onNotesLost })
          if (prior) return prior
          checked = true
          await this.save(ledger)
          // The action follows at once: a power cut must not lose its note.
          await syncToDisk(this.path)
          return undefined
        },
        signal,
      )
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof ActionNotesLostError) throw error
      if (!orInMemory) {
        const kept = checked
          ? undefined
          : await this.unsaved.find(entry.callerId, entry.key, entry.place)
        if (kept) return kept
        throw error
      }
      if (!checked) {
        const prior = await this.findOrDoubt(entry).catch((doubt) => {
          if (!onNotesLost) throw doubt
          onNotesLost()
        })
        if (prior) return prior
      }
      await this.unsaved.start(entry)
      return 'in-memory'
    }
  }

  /** Notes that cannot be read may hold this action, as damaged ones may. */
  private async findOrDoubt({
    callerId,
    key,
    place,
  }: ActionLedgerStart): Promise<ActionLedgerEntry | undefined> {
    const kept = await this.unsaved.find(callerId, key, place)
    if (kept) return kept
    try {
      return await this.find(callerId, key, place)
    } catch (error) {
      if (error instanceof ActionNotesLostError) throw error
      throw new ActionNotesLostError('Notes of earlier actions are unreadable.')
    }
  }

  settle(
    callerId: string,
    key: string,
    status: Exclude<ActionLedgerStatus, 'started'>,
  ): Promise<void> {
    this.end({ callerId, key, status })
    return this.saveKept()
  }

  discard(callerId: string, key: string): Promise<void> {
    this.end({ callerId, key })
    return this.saveKept()
  }

  private end(ending: Omit<Ending, 'at'>): void {
    const { callerId, key, status } = ending
    if (status) void this.unsaved.settle(callerId, key, status)
    else void this.unsaved.discard(callerId, key)
    this.endings.push({ ...ending, at: (this.options.now ?? Date.now)() })
  }

  /** Saves what is only in memory. If that fails, it is tried again later. */
  private saveKept(): Promise<void> {
    return this.inTurn((askedAt) =>
      this.whileLocked(askedAt, async () => this.save(await this.read())),
    ).catch(() => {})
  }

  /** Writes the file, after which its notes are no longer unsaved. */
  private async save(ledger: ReadLedger): Promise<void> {
    await this.write(ledger)
    this.failed = undefined
    this.setAside = undefined
    this.endings.splice(0, ledger.endings)
    for (const note of ledger.unsaved) {
      const now = await this.unsaved.find(note.callerId, note.key)
      // One that changed meanwhile is not in the file as it is now.
      if (isDeepStrictEqual(now, note)) {
        await this.unsaved.discard(note.callerId, note.key)
      }
    }
  }

  private async read(): Promise<ReadLedger> {
    const unsaved = this.unsaved.entries()
    const endings = [...this.endings]
    let text: string
    try {
      text = await readFile(this.path, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // No file yet: nothing has been written down.
      return {
        memory: new MemoryActionLedger(unsaved, this.options),
        unsaved,
        endings: endings.length,
      }
    }
    const file = parseLedgerFile(text)
    // No lost note is newer than the file it was in.
    const notesLostAt = file.damaged
      ? Math.min((await stat(this.path)).mtimeMs, Date.now())
      : file.notesLostAt
    const saved = endings.reduce(withEnding, file.entries)
    return {
      memory: new MemoryActionLedger([...saved, ...unsaved], {
        ...this.options,
        notesLostAt,
      }),
      ...(file.damaged && { damaged: text }),
      unsaved,
      endings: endings.length,
    }
  }

  /** Replaces the file. Only while it is locked. */
  private async write({ memory, damaged }: ReadLedger): Promise<void> {
    if (damaged !== undefined && damaged !== this.setAside) {
      logger.warn('Action ledger file is damaged; keeping a copy', {
        path: this.path,
      })
      // Copied, not moved: with no file, everything would read as not done.
      await copyFile(this.path, `${this.path}.corrupt-${randomUUID()}`)
      this.setAside = damaged
    }
    const notesLostAt = memory.notesLostAt()
    const file: LedgerFile = {
      version: FILE_VERSION,
      entries: memory.entries(),
      ...(notesLostAt !== undefined && { notesLostAt }),
    }
    await writePrivateFile(
      this.path,
      `${JSON.stringify(file)}\n`,
      this.failed && FAILING_WAIT_MS,
    )
  }
}

/** The notes with one ending written down. A note made after it stays. */
function withEnding(
  notes: ActionLedgerEntry[],
  { callerId, key, status, at }: Ending,
): ActionLedgerEntry[] {
  return notes.flatMap((note) => {
    if (note.callerId !== callerId || note.key !== key) return [note]
    if (note.startedAt > at) return [note]
    return status ? [{ ...note, status, updatedAt: at }] : []
  })
}

/** Returns once the file, and on other systems its name, is on the disk. */
async function syncToDisk(path: string): Promise<void> {
  // Windows flushes only through a writable handle and has none for folders.
  const targets: [path: string, flags: string][] = [[path, 'r+']]
  if (process.platform !== 'win32') targets.push([dirname(path), 'r'])
  for (const [target, flags] of targets) {
    const handle = await open(target, flags)
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

/** The notes of a ledger file that can be read, and whether any cannot. */
export function parseLedgerFile(text: string): {
  entries: ActionLedgerEntry[]
  damaged: boolean
  notesLostAt?: number
} {
  let parsed: Partial<LedgerFile> | null
  try {
    parsed = JSON.parse(text)
  } catch {
    return { entries: [], damaged: true }
  }
  if (!Array.isArray(parsed?.entries)) return { entries: [], damaged: true }
  // One malformed note is dropped; the rest still guard their actions.
  const entries = parsed.entries.filter(isActionLedgerEntry)
  const { notesLostAt } = parsed
  const damaged =
    entries.length < parsed.entries.length ||
    (notesLostAt !== undefined && !Number.isFinite(notesLostAt))
  return { entries, damaged, ...(!damaged && { notesLostAt }) }
}

export function actionLedgerPath(base = getDataDir()): string {
  return join(base, ACTION_LEDGER_FILE_NAME)
}

let defaultLedger: FileActionLedger | undefined

/** The process-wide ledger every browser tool call shares (browser-tool-dispatch.ts). */
export function getActionLedger(): ActionLedger {
  defaultLedger ??= new FileActionLedger(actionLedgerPath())
  return defaultLedger
}
