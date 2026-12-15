/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The server's action ledger: the notes `act` writes before a commit action
 * (place order, pay, send...) so a step retried after a failure, a crash or a
 * restart cannot do it twice (see @roo/browser-mcp tools/action-ledger.ts).
 *
 * Notes live in one JSON file in the data directory, loaded on first use and
 * rewritten after every change. A write goes to a temp file renamed over the
 * old one, so a crash mid-write leaves the previous file whole. Notes expire
 * after ACTION_LEDGER_TTL_MS (24 hours). A file that cannot be parsed is set
 * aside and the ledger starts empty: the feature degrades to "no notes", it
 * never blocks the server or an action.
 */

import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ActionLedger,
  type ActionLedgerEntry,
  type ActionLedgerStart,
  type ActionLedgerStatus,
  isActionLedgerEntry,
  MemoryActionLedger,
  type MemoryActionLedgerOptions,
} from '@roo/browser-mcp/tools/action-ledger'
import { getDataDir } from '../data-dir'
import { logger } from '../logger'
import { writePrivateFile } from '../vault/secret-vault'

const ACTION_LEDGER_FILE_NAME = 'action-ledger.json'
const FILE_VERSION = 1

interface LedgerFile {
  version: number
  entries: ActionLedgerEntry[]
}

/** A ledger persisted to `path`; see the module comment. */
export class FileActionLedger implements ActionLedger {
  private loaded: Promise<MemoryActionLedger> | undefined
  /** Writes run one after another so an older snapshot never lands last. */
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    private readonly options: MemoryActionLedgerOptions = {},
  ) {}

  async find(
    callerId: string,
    key: string,
  ): Promise<ActionLedgerEntry | undefined> {
    return (await this.memory()).find(callerId, key)
  }

  async start(entry: ActionLedgerStart): Promise<void> {
    const memory = await this.memory()
    await memory.start(entry)
    await this.persist(memory)
  }

  async settle(
    callerId: string,
    key: string,
    status: Exclude<ActionLedgerStatus, 'started'>,
  ): Promise<void> {
    const memory = await this.memory()
    await memory.settle(callerId, key, status)
    await this.persist(memory)
  }

  async discard(callerId: string, key: string): Promise<void> {
    const memory = await this.memory()
    await memory.discard(callerId, key)
    await this.persist(memory)
  }

  private memory(): Promise<MemoryActionLedger> {
    this.loaded ??= this.load()
    return this.loaded
  }

  private async load(): Promise<MemoryActionLedger> {
    let text: string
    try {
      text = await readFile(this.path, 'utf-8')
    } catch {
      // No file yet (or unreadable): nothing has been written down.
      return new MemoryActionLedger([], this.options)
    }
    const entries = parseLedgerFile(text)
    if (!entries) {
      logger.warn('Action ledger file is unreadable; starting empty', {
        path: this.path,
      })
      // Keep the bad file for inspection instead of overwriting it blind.
      await rename(this.path, `${this.path}.corrupt-${Date.now()}`).catch(
        () => {},
      )
      return new MemoryActionLedger([], this.options)
    }
    return new MemoryActionLedger(entries, this.options)
  }

  /**
   * Writes the current notes. A failed write is logged, not thrown: the
   * in-memory notes still guard this process, and the act must not fail
   * because the disk did.
   */
  private persist(memory: MemoryActionLedger): Promise<void> {
    this.writes = this.writes.then(async () => {
      const file: LedgerFile = {
        version: FILE_VERSION,
        entries: memory.entries(),
      }
      try {
        await writePrivateFile(this.path, `${JSON.stringify(file)}\n`)
      } catch (error) {
        logger.warn('Action ledger could not be saved', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
    return this.writes
  }
}

/** The entries of a ledger file, or undefined when it is not one. */
export function parseLedgerFile(text: string): ActionLedgerEntry[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const entries = (parsed as Partial<LedgerFile>).entries
  if (!Array.isArray(entries)) return undefined
  // One malformed note is dropped; the rest still guard their actions.
  return entries.filter(isActionLedgerEntry)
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
