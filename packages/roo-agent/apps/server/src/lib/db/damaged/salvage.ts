/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Copies everything readable from a damaged database into a new one, chats
 * first:
 *
 *   1. every row SQLite itself still shows. These are never replaced below;
 *   2. from the raw pages, rows SQLite could not get to, also when no table
 *      leads to their page any more (see keepStrays for deleted ones);
 *   3. of a chat whose text is broken, the messages that are still whole.
 *
 * Rows are checked before they are kept, because a damaged page can hold
 * values that look like data but would break Roo when it reads them.
 */

import type { Database, SQLQueryBindings } from 'bun:sqlite'
import { getTableColumns, getTableName, is } from 'drizzle-orm'
import { type SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core'
import * as schema from '../schema'
import { lastUserText, wholeMessages } from './cut-messages'
import { isDamageError } from './damage-check'
import { IndexWitness } from './index-witness'
import {
  type CellValue,
  CutText,
  type IndexContent,
  LOST,
  type PageReader,
  type Row,
  type Schema,
  type SchemaEntry,
  type TableColumn,
} from './page-reader'
import {
  columnsOf,
  recognise,
  type TargetTable,
  targetTables,
} from './salvage-tables'

const CHATS = 'conversations'
const ONE_DAY = 24 * 60 * 60 * 1000

export interface SalvageResult {
  /** Chats in the new database. */
  chats: number
  /** Chats of which only some messages were readable. */
  cutShort: number
  /** False when something else was unreadable or time ran out. */
  complete: boolean
}

/** Tells a salvage to stop: it takes too long without finding anything. */
export interface Patience {
  progress: () => void
  isOver: () => boolean
}

export interface SalvageOptions {
  /** The damaged file as SQLite reads it; null when it can't open it. */
  shown: Database | null
  reader: PageReader
  schema: Schema
  target: Database
  /** An empty database made the other way, for its column orders. */
  otherLayout: Database
  /** When the damaged file was last written; dates chats that lost theirs. */
  savedAt: number
  patience: Patience
}

type Values = Map<string, CellValue>

/** What SQLite showed of a table. */
class ShownRows {
  /** In a damaged table two rows can have the same number. */
  readonly rowIds = new Set<number>()
  /** Chats with a broken text. */
  private readonly broken = new Map<string, Values>()

  addBroken(rowId: number, chat: Values): void {
    this.broken.set(brokenKey(rowId, chat), chat)
  }

  takeBroken(rowId: number, chat: Values | null): Values | undefined {
    const key = brokenKey(rowId, chat)
    const values = this.broken.get(key)
    this.broken.delete(key)
    return values
  }

  brokenLeft(): Values[] {
    return [...this.broken.values()]
  }
}

/**
 * Brings the damaged file's rows into `target`, which has the tables already.
 * A row the target has is never replaced.
 */
export function salvage(options: SalvageOptions): SalvageResult {
  return new Salvage(options).run()
}

class Salvage {
  private readonly tables: TargetTable[]
  private readonly trees: Map<string, ReturnType<PageReader['tablePages']>>
  /** The indexes, and the tables that are stored like one. */
  private readonly indexes: Map<string, IndexContent>
  private readonly witnesses: Map<string, IndexWitness>
  /** Tables something is missing from, for the links to them. */
  private readonly lossy = new Set<string>()
  private readonly cutShort = new Set<string>()
  /** Chats SQLite shows with their whole text. */
  private readonly shownWhole = new Set<string>()
  private complete: boolean

  constructor(private readonly options: SalvageOptions) {
    const { reader, schema, target, otherLayout } = options
    this.tables = targetTables(target, otherLayout)
    this.complete = !reader.losesTransactions
    // Only search indexes have tables without row numbers.
    const isTable = ({ type, sql }: SchemaEntry) =>
      type === 'table' && !/WITHOUT ROWID/i.test(sql)
    // The new database has every table there was. Another name is a broken one,
    // and the pages of that table are read like others no table leads to.
    const names = new Set(this.tables.map(({ name }) => name))
    const stored = schema.entries
      .filter((entry) => entry.rootPage > 0)
      .filter(
        (entry) =>
          !isTable(entry) ||
          names.has(entry.name) ||
          entry.name.startsWith('sqlite_'),
      )
    this.trees = new Map(
      stored
        .filter(isTable)
        .map((entry) => [entry.name, reader.tablePages(entry.rootPage)]),
    )
    this.indexes = new Map(
      stored
        .filter((entry) => !isTable(entry))
        .map((entry) => [entry.name, reader.indexContent(entry.rootPage)]),
    )
    this.witnesses = new Map(
      this.tables
        .filter((table) => table.wanted)
        .map((table) => [
          table.name,
          new IndexWitness(table, this.indexes, target),
        ]),
    )
  }

  run(): SalvageResult {
    const { reader, schema, target } = this.options
    const wanted = this.tables.filter((table) => table.wanted)
    const lost = wanted.filter(({ name }) => !this.trees.get(name)?.whole)
    const missing = schema.whole
      ? lost.filter(({ name }) => this.trees.has(name))
      : lost
    for (const { name } of missing) this.lose(name)

    const known = new Set([
      ...schema.pages,
      ...[...this.trees.values()].flatMap((tree) => [...tree.pages]),
    ])
    const leaves = [...this.trees.values()].flatMap((tree) => tree.leaves)
    const owners = reader.noteOverflow(leaves, known)
    const strays = [...reader.strayLeaves(known)]
    const strayOwners = reader.noteOverflow(strays, known, owners)
    // Nothing is broken and yet there are loose pages: some are old.
    if (strays.length > 0 && missing.length === 0) reader.noteVersions()
    const ofIndexes = [...this.indexes.values()].flatMap((i) => [...i.pages])
    if (reader.hasLooseEnds(new Set([...known, ...ofIndexes]))) {
      this.complete = false
    }
    const readFree = () => {
      const free = reader.freeLeaves(known)
      reader.noteOverflow(free, known, strayOwners)
      return free
    }

    target.exec('PRAGMA foreign_keys = OFF')
    target.exec('BEGIN IMMEDIATE')
    try {
      this.fill(wanted, strays, readFree)
      target.exec('COMMIT')
    } catch (error) {
      target.exec('ROLLBACK')
      throw error
    }

    return {
      chats: countRows(target, CHATS),
      cutShort: this.cutShort.size,
      complete: this.complete,
    }
  }

  private fill(
    wanted: TargetTable[],
    strays: readonly number[],
    readFree: () => number[],
  ): void {
    const chatsFirst = (table: TargetTable) => (table.name === CHATS ? 0 : 1)
    wanted.sort((a, b) => chatsFirst(a) - chatsFirst(b))
    for (const table of wanted) this.keepTable(table)
    this.keepStrays(strays, (...row) => this.mayBeLive(...row))
    const chats = this.witnesses.get(CHATS)
    if (chats?.hasMissing()) {
      // The list of free pages can be old as well.
      this.keepStrays(
        readFree(),
        (table, rowId, values) =>
          table.name === CHATS && chats.isMissing(rowId, values),
      )
    }
    for (const [name, witness] of this.witnesses) {
      if (witness.hasMissing()) this.lose(name)
    }
    this.dropBrokenReferences()
  }

  private lose(table: string): void {
    this.complete = false
    this.lossy.add(table)
  }

  /** Compares a row with what the indexes say about it. */
  private tick(table: TargetTable, rowId: number, values: Values): void {
    const witness = this.witnesses.get(table.name)
    if (!witness) return
    if ([...values.values()].some(isLost)) {
      witness.tickKey(rowId, values)
    } else if (!witness.tick(rowId, values)) {
      this.complete = false
      this.options.reader.noteVersions()
    }
  }

  private keepTable(table: TargetTable): void {
    const shown = new ShownRows()
    const all = this.keepShown(table, shown)
    if (!all || shown.brokenLeft().length > 0) this.keepTree(table, shown)
    for (const values of shown.brokenLeft()) {
      this.keepCut(
        table,
        new Map([['id', values.get('id') ?? null]]),
        [],
        values,
      )
    }
  }

  /** Copies what SQLite shows. False when it could not get to the end. */
  private keepShown(table: TargetTable, rows: ShownRows): boolean {
    const { shown, patience } = this.options
    if (!shown) return false
    // A damaged part in the middle hides the rest; the way back shows more.
    for (const order of ['ASC', 'DESC']) {
      const met = new Set<number>()
      try {
        const query = shown.prepare<Record<string, CellValue>, []>(
          `SELECT rowid AS "row id", * FROM "${table.name}" NOT INDEXED ORDER BY rowid ${order}`,
        )
        try {
          for (const row of query.iterate()) {
            if (patience.isOver()) {
              this.lose(table.name)
              return true
            }
            const rowId = Number(row['row id'])
            if (!met.has(rowId)) patience.progress()
            met.add(rowId)
            this.keepShownRow(table, row, rows)
          }
          if (order === 'ASC') return true
        } finally {
          query.finalize()
        }
      } catch (error) {
        if (!isUnreadable(error)) throw error
      }
    }
    this.keepShownByKey(table, shown, rows)
    return false
  }

  /** Rows between two damaged parts: SQLite gets to them through the index. */
  private keepShownByKey(
    table: TargetTable,
    shown: Database,
    rows: ShownRows,
  ): void {
    const keys = this.witnesses.get(table.name)?.missingKeys() ?? []
    const isKey = table.key.map((name) => `"${name}" = ?`).join(' AND ')
    if (keys.length === 0) return
    for (const key of keys) {
      if (this.options.patience.isOver()) return
      const query = readShown(() =>
        shown.prepare<Record<string, CellValue>, SQLQueryBindings[]>(
          `SELECT rowid AS "row id", * FROM "${table.name}" WHERE ${isKey}`,
        ),
      )
      if (!query) return
      try {
        const row = readShown(() => query.get(...(key as SQLQueryBindings[])))
        if (row) this.keepShownRow(table, row, rows)
      } finally {
        query.finalize()
      }
    }
  }

  private keepShownRow(
    table: TargetTable,
    row: Record<string, CellValue>,
    rows: ShownRows,
  ): void {
    const values = new Map(Object.entries(row))
    const rowId = Number(values.get('row id'))
    values.delete('row id')
    if (table.name === CHATS && !isChatText(values.get('messages'))) {
      rows.addBroken(rowId, values)
      this.witnesses.get(CHATS)?.tickKey(rowId, values)
      return
    }
    rows.rowIds.add(rowId)
    this.tick(table, rowId, values)
    this.keep(table, values, true)
    if (table.name === CHATS) this.shownWhole.add(String(values.get('id')))
  }

  /** Reads the rows of a table that SQLite did not show from its pages. */
  private keepTree(table: TargetTable, shown: ShownRows): void {
    const { reader, schema, patience } = this.options
    const entry = schema.entries.find((item) => item.name === table.name)
    const columns = columnsOf(table, entry?.sql ?? '')
    const leaves = this.trees.get(table.name)?.leaves ?? []
    const met = new Set<number>()
    const twice = new Set<number>()
    for (const leaf of leaves) {
      for (const { rowId } of reader.rows(leaf)) {
        if (met.has(rowId)) twice.add(rowId)
        met.add(rowId)
      }
    }
    for (const leaf of leaves) {
      for (const row of reader.rows(leaf)) {
        if (patience.isOver()) {
          this.lose(table.name)
          return
        }
        if (shown.rowIds.has(row.rowId) && !twice.has(row.rowId)) continue
        if (!this.keepRead(table, columns, row, shown)) this.lose(table.name)
      }
    }
  }

  /** Rows on pages no table leads to, where the table is certain. */
  private keepStrays(
    strays: readonly number[],
    isWanted: (table: TargetTable, rowId: number, values: Values) => boolean,
  ): void {
    const { reader, patience } = this.options
    for (const leaf of strays) {
      if (patience.isOver()) {
        this.lose(CHATS)
        return
      }
      const rows = [...reader.rows(leaf)]
      const readable = rows.flatMap((row) => {
        const values = row.read()
        return values ? [values] : []
      })
      const found = recognise(readable, this.tables)
      if (!found) continue
      const { table, columns } = found
      for (const row of rows) {
        const values = named(columns, row.read(), row.rowId)
        if (values && isWanted(table, row.rowId, values)) {
          this.keepRead(table, columns, row)
        }
      }
    }
  }

  /**
   * Whether a row on a loose page is one the user still has. The page got loose
   * because the way to it is lost or old, or because the list of free pages is
   * old and the row was deleted. The indexes tell the two apart. When they
   * can't, a chat comes back: a deleted one is easily deleted again, a lost one
   * is lost. Anything else could act by itself, like a deleted task, and only
   * comes back when its table is broken.
   */
  private mayBeLive(
    table: TargetTable,
    rowId: number,
    values: Values,
  ): boolean {
    const witness = this.witnesses.get(table.name)
    if (!witness || witness.names(rowId, values)) return true
    if (table.name === CHATS) {
      return !witness.isGone(rowId, values, 'last_messaged_at')
    }
    return !witness.isReliable() && !this.trees.get(table.name)?.whole
  }

  /** Keeps one row read from its page. False when that was not possible. */
  private keepRead(
    table: TargetTable,
    columns: readonly TableColumn[],
    row: Row,
    shownRows?: ShownRows,
  ): boolean {
    const values = named(columns, row.read(), row.rowId)
    const shown = shownRows?.takeBroken(row.rowId, values)
    if (values && !shown) this.tick(table, row.rowId, values)
    if (table.name !== CHATS) return !!values && this.keep(table, values, false)
    if (values && !shown && ![...values.values()].some(isLost)) {
      if (isChatText(values.get('messages'))) {
        return this.keep(table, values, false)
      }
    }
    const certain = named(columns, row.readCertain(), row.rowId)
    const text = certain?.get('messages')
    const messages =
      text instanceof CutText || typeof text === 'string'
        ? wholeMessages(
            text instanceof CutText
              ? text.bytes
              : new TextEncoder().encode(text),
          )
        : []
    if (!shown && messages.length === 0) return false
    return this.keepCut(table, certain ?? new Map(), messages, shown)
  }

  /**
   * Keeps a chat with the messages that are still whole; what else was lost
   * with the others (dates, agent) gets a safe guess. Of what SQLite shows of
   * such a chat only the dates are used: everything behind the broken text can
   * be another chat's.
   */
  private keepCut(
    table: TargetTable,
    values: Values,
    messages: ReturnType<typeof wholeMessages>,
    shown?: Values,
  ): boolean {
    const kept = new Map([...values].filter(([, value]) => !isLost(value)))
    const fill = (name: string, value: CellValue) => {
      if (kept.get(name) == null) kept.set(name, value)
    }
    const { savedAt } = this.options
    const fillDate = (name: string) => {
      const date = kept.get(name) ?? shown?.get(name)
      const isPossible = typeof date === 'number' && date <= savedAt + ONE_DAY
      kept.set(name, isPossible ? date : savedAt)
    }
    if (shown) fill('id', shown.get('id') ?? null)
    kept.set('messages', JSON.stringify(messages))
    fill('last_user_message', lastUserText(messages))
    fill('target_type', 'browseros')
    fillDate('last_messaged_at')
    fillDate('created_at')
    fillDate('updated_at')
    const id = String(kept.get('id'))
    if (this.shownWhole.has(id)) {
      // Another copy of the chat is whole, which says more than this one.
      const whole = table.kept.get(JSON.stringify([id]))?.updated ?? 0
      if (Number(kept.get('updated_at')) > whole) this.cutShort.add(id)
      return true
    }
    if (!this.keep(table, kept, !!shown)) return false
    this.cutShort.add(String(kept.get('id')))
    return true
  }

  /**
   * Adds a row. Of two versions the newer one stays, but one SQLite shows never
   * makes room for one read from the pages.
   */
  private keep(table: TargetTable, values: Values, isShown: boolean): boolean {
    const usable = usableValues(table.name, values)
    if (!usable) {
      this.lose(table.name)
      return false
    }
    if (usable.size < values.size) this.complete = false

    const key = JSON.stringify(table.key.map((name) => usable.get(name)))
    const updated = Number(usable.get('updated_at') ?? 0)
    const other = table.kept.get(key)
    if (other?.isShown && !isShown) {
      if (updated > other.updated) this.complete = false
      return true
    }
    if (other && other.updated >= updated) return true
    if (table.insert(usable) === 0) {
      this.lose(table.name)
      return false
    }
    table.kept.set(key, { isShown, updated })
    if (table.name === CHATS) this.cutShort.delete(String(usable.get('id')))
    this.options.patience.progress()
    return true
  }

  /**
   * Rows whose partner was unreadable get what deleting the partner would have
   * done: the link is cleared, or the row goes.
   */
  private dropBrokenReferences(): void {
    const { target } = this.options
    const broken = target
      .query<
        { table: string; rowid: number; parent: string; fkid: number },
        []
      >('PRAGMA foreign_key_check')
      .all()
    for (const { table, rowid, parent, fkid } of broken) {
      if (!this.lossy.has(parent)) continue
      const link = target
        .query<{ id: number; from: string; on_delete: string }, []>(
          `PRAGMA foreign_key_list("${table}")`,
        )
        .all()
        .find((key) => key.id === fkid)
      if (!link) continue
      target
        .query(
          link.on_delete === 'SET NULL'
            ? `UPDATE "${table}" SET "${link.from}" = NULL WHERE rowid = ?`
            : `DELETE FROM "${table}" WHERE rowid = ?`,
        )
        .run(rowid)
    }
  }
}

/** Damage, or no such table: then the list of tables is damaged as well. */
function isUnreadable(error: unknown): boolean {
  const { code } = error as { code?: string }
  return isDamageError(error) || code === 'SQLITE_ERROR'
}

function readShown<Result>(read: () => Result): Result | null {
  try {
    return read()
  } catch (error) {
    if (isUnreadable(error)) return null
    throw error
  }
}

function brokenKey(rowId: number, chat: Values | null): string {
  return `${rowId} ${String(chat?.get('id'))}`
}

function named(
  columns: readonly TableColumn[],
  row: readonly CellValue[] | null,
  rowId: number,
): Values | null {
  if (!row || row.length > columns.length) return null
  return new Map(
    row.map((value, index) => [
      columns[index].name,
      columns[index].isRowId ? rowId : value,
    ]),
  )
}

function isLost(value: CellValue): boolean {
  return value === LOST || value instanceof CutText
}

/** Columns Roo reads as JSON, by table; a broken value would stop it. */
const jsonColumns = new Map<string, SQLiteColumn[]>(
  Object.values(schema)
    .filter((table) => is(table, SQLiteTable))
    .map((table) => [
      getTableName(table),
      Object.values(getTableColumns(table)).filter(
        (column) => column.dataType === 'json',
      ),
    ]),
)

/** The values Roo can read, or null when the row makes no sense without one. */
function usableValues(
  table: string,
  values: Values,
): Map<string, SQLQueryBindings> | null {
  const usable = new Map<string, SQLQueryBindings>()
  for (const [name, value] of values) {
    if (value === LOST || typeof value === 'symbol') return null
    if (value instanceof CutText || value instanceof Uint8Array) return null
    usable.set(name, value)
  }
  for (const column of jsonColumns.get(table) ?? []) {
    const value = usable.get(column.name)
    if (value == null || isJson(value)) continue
    if (column.notNull && !column.hasDefault) return null
    usable.delete(column.name)
  }
  return usable
}

function isJson(value: unknown): boolean {
  return parsed(value) !== undefined
}

function isChatText(value: unknown): boolean {
  return Array.isArray(parsed(value))
}

function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

export function countRows(target: Database, table: string): number {
  return (
    target
      .query<{ total: number }, []>(`SELECT count(*) AS total FROM "${table}"`)
      .get()?.total ?? 0
  )
}
