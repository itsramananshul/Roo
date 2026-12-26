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
 * expired every action without a note is in doubt (ActionNotesLostError).
 *
 * In Full access, or once the user said yes, an action does not depend on the
 * disk (`orInMemory`): a note that cannot be saved is kept in memory and goes
 * into the file with the next change that can be saved. Only a restart before
 * that forgets it.
 */

import { randomUUID } from 'node:crypto'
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

interface LedgerFile {
  version: number
  entries: ActionLedgerEntry[]
  /** Set after notes were lost: when the damaged file was last written. */
  notesLostAt?: number
}

interface ReadLedger {
  memory: MemoryActionLedger
  damaged: boolean
  /** The notes in `memory` that were not in the file yet. */
  unsaved: ActionLedgerEntry[]
}

/** A ledger persisted to `path`; see the module comment. */
export class FileActionLedger implements ActionLedger {
  /** Notes that could not be saved yet; see the module comment. */
  private readonly unsaved: MemoryActionLedger
  /** The last start, so that two of one action cannot both miss the other. */
  private starts: Promise<unknown> = Promise.resolve()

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
    const started = this.starts.then(() => this.startNext(entry, options))
    this.starts = started.catch(() => {})
    return started
  }

  private async startNext(
    entry: ActionLedgerStart,
    { once = false, orInMemory = false }: ActionLedgerStartOptions,
  ): Promise<ActionLedgerEntry | 'in-memory' | undefined> {
    let checked = !once
    try {
      return await withFileLock(this.path, async () => {
        const ledger = await this.read()
        const prior = await ledger.memory.start(entry, { once })
        if (prior) return prior
        checked = true
        await this.save(ledger)
        // The action follows at once: a power cut must not lose its note.
        await syncToDisk(this.path)
        return undefined
      })
    } catch (error) {
      if (error instanceof ActionNotesLostError) throw error
      if (!orInMemory) {
        const kept = checked
          ? undefined
          : await this.unsaved.find(entry.callerId, entry.key, entry.place)
        if (kept) return kept
        throw error
      }
      if (!checked) {
        const prior = await this.findOrDoubt(entry)
        if (prior) return prior
      }
      warnNotSaved(error)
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
    return this.change((memory) => memory.settle(callerId, key, status))
  }

  discard(callerId: string, key: string): Promise<void> {
    return this.change((memory) => memory.discard(callerId, key))
  }

  /** Records how an action ended. What is not saved leaves it "started". */
  private async change(
    edit: (memory: MemoryActionLedger) => Promise<void>,
  ): Promise<void> {
    await edit(this.unsaved)
    try {
      await withFileLock(this.path, async () => {
        const ledger = await this.read()
        await edit(ledger.memory)
        await this.save(ledger)
      })
    } catch (error) {
      warnNotSaved(error)
    }
  }

  /** Writes the file, after which its notes are no longer unsaved. */
  private async save(ledger: ReadLedger): Promise<void> {
    await this.write(ledger)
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
    let text: string
    try {
      text = await readFile(this.path, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // No file yet: nothing has been written down.
      return {
        memory: new MemoryActionLedger(unsaved, this.options),
        damaged: false,
        unsaved,
      }
    }
    const file = parseLedgerFile(text)
    // No lost note is newer than the file it was in.
    const notesLostAt = file.damaged
      ? Math.min((await stat(this.path)).mtimeMs, Date.now())
      : file.notesLostAt
    return {
      memory: new MemoryActionLedger([...file.entries, ...unsaved], {
        ...this.options,
        notesLostAt,
      }),
      damaged: file.damaged,
      unsaved,
    }
  }

  /** Replaces the file. Only while it is locked. */
  private async write({ memory, damaged }: ReadLedger): Promise<void> {
    if (damaged) {
      logger.warn('Action ledger file is damaged; keeping a copy', {
        path: this.path,
      })
      // Copied, not moved: with no file, everything would read as not done.
      await copyFile(this.path, `${this.path}.corrupt-${randomUUID()}`)
    }
    const notesLostAt = memory.notesLostAt()
    const file: LedgerFile = {
      version: FILE_VERSION,
      entries: memory.entries(),
      ...(notesLostAt !== undefined && { notesLostAt }),
    }
    await writePrivateFile(this.path, `${JSON.stringify(file)}\n`)
  }
}

function warnNotSaved(error: unknown): void {
  logger.warn('Action ledger could not be saved', {
    error: error instanceof Error ? error.message : String(error),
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
