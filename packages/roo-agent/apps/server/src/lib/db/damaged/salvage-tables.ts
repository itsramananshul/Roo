/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What a salvage has to know about tables: which ones it fills, their columns,
 * and which table a page belongs to when nothing says so any more.
 */

import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { trackStatements } from '../statements'
import { wholeMessages } from './cut-messages'
import {
  type CellValue,
  CutText,
  fitsTable,
  type PageReader,
  type Schema,
  type TableColumn,
} from './page-reader'

const MIGRATIONS = '__drizzle_migrations'

/**
 * Not brought over. The migration list belongs to the new file, and a run that
 * was going when the old file broke must not start again by itself.
 */
const LEFT_OUT = new Set([MIGRATIONS, 'conversation_run_states'])

/** A guess here would let a device in that the user never paired. */
const NEVER_GUESSED = new Set(['remote_devices'])

export interface TargetTable {
  name: string
  /** False for tables that are only known so they are not taken for others. */
  wanted: boolean
  key: string[]
  /**
   * The column orders this table can have. A database made by the migrations
   * and one made without them store the same columns in a different order.
   */
  layouts: TableColumn[][]
  kept: Map<string, { isShown: boolean; updated: number }>
  /** Returns how many rows were written: none when a rule forbids the row. */
  insert: (values: Map<string, SQLQueryBindings>) => number
}

export function targetTables(target: Database, other: Database): TargetTable[] {
  const all = target
    .query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
  const searchIndexes = all.filter(({ sql }) => /^CREATE VIRTUAL/i.test(sql))
  const ofSearchIndex = (name: string) =>
    searchIndexes.some((index) => name.startsWith(`${index.name}_`))
  const tables = all
    .filter((table) => !searchIndexes.includes(table))
    .map(({ name }): TargetTable => {
      const { columns, key } = tableColumns(target, name)
      return {
        name,
        // Search indexes fill themselves through their triggers.
        wanted: !LEFT_OUT.has(name) && !ofSearchIndex(name),
        key,
        layouts: [columns, tableColumns(other, name).columns],
        kept: existingRows(target, name, key),
        insert: (values) => insertRow(target, { name, columns, key }, values),
      }
    })
  return [...tables, tableList()]
}

/** SQLite's own list of tables, whose rows look like ordinary ones. */
function tableList(): TargetTable {
  const column = (name: string, type: string, nullable = false) => ({
    name,
    type,
    nullable,
    hasDefault: false,
    isRowId: false,
  })
  return {
    name: 'sqlite_master',
    wanted: false,
    key: [],
    layouts: [
      [
        column('type', 'text'),
        column('name', 'text'),
        column('tbl_name', 'text'),
        column('rootpage', 'integer'),
        column('sql', 'text', true),
      ],
    ],
    kept: new Map(),
    insert: () => 0,
  }
}

/**
 * The table a loose page belongs to; null when that is not certain. All rows of
 * a page are of one table. Rows whose end is lost can fit several, but only a
 * chat has messages in its second place.
 */
export function recognise(
  rows: readonly CellValue[][],
  tables: readonly TargetTable[],
): { table: TargetTable; columns: TableColumn[] } | null {
  if (rows.length === 0) return null
  const longest = Math.max(...rows.map((row) => row.length))
  const fitting = tables.flatMap((table) => {
    const columns = table.layouts.find(
      (layout) =>
        layout.length > 0 && rows.every((row) => fitsTable(row, layout)),
    )
    return columns ? [{ table, columns }] : []
  })
  const full = fitting.filter(({ columns }) => columns.length === longest)
  const best = full.length > 0 ? full : fitting
  const [only] = best
  if (best.length === 1) {
    const isGuess = full.length === 0 && NEVER_GUESSED.has(only.table.name)
    return only.table.wanted && !isGuess ? only : null
  }
  const chat = best.find(({ table }) => table.name === 'conversations')
  return chat && rows.some(hasMessages) ? chat : null
}

function hasMessages(row: readonly CellValue[]): boolean {
  const messages = row[1]
  return messages instanceof CutText && wholeMessages(messages.bytes).length > 0
}

/** Column order as the damaged file stored it; it differs between versions. */
function storedColumns(createSql: string): TableColumn[] | null {
  const memory = trackStatements(new Database(':memory:'))
  try {
    memory.exec(createSql)
    const name = memory
      .query<{ name: string }, []>('SELECT name FROM sqlite_master LIMIT 1')
      .get()?.name
    return name ? tableColumns(memory, name).columns : null
  } catch {
    return null
  } finally {
    memory.close()
  }
}

/**
 * The columns of a table in the order the damaged file has them. When its
 * definition is damaged too, the known order that is most like it.
 */
export function columnsOf(table: TargetTable, createSql: string) {
  const names = new Set(table.layouts[0].map(({ name }) => name))
  const stored = storedColumns(createSql)
  if (stored?.every(({ name }) => names.has(name))) return stored
  const placeOf = ({ name }: TableColumn) =>
    createSql.search(new RegExp(`\\b${name}\\b`))
  const inOrder = (layout: TableColumn[]) =>
    layout.filter(
      (column, i) => i > 0 && placeOf(layout[i - 1]) < placeOf(column),
    ).length
  return table.layouts.reduce((best, layout) =>
    inOrder(layout) > inOrder(best) ? layout : best,
  )
}

/** The name can be nonsense from the damaged file, so it is not put in the SQL. */
function tableColumns(sqlite: Database, table: string) {
  const info = sqlite
    .query<
      {
        name: string
        type: string
        notnull: number
        dflt_value: string | null
        pk: number
      },
      [string]
    >('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)')
    .all(table)
  const key = info.filter((column) => column.pk > 0).map(({ name }) => name)
  return {
    key,
    columns: info.map((column) => ({
      name: column.name,
      type: column.type,
      nullable: column.notnull === 0,
      hasDefault: column.dflt_value !== null,
      isRowId:
        key.length === 1 && column.pk > 0 && /^integer$/i.test(column.type),
    })),
  }
}

function existingRows(target: Database, table: string, key: string[]) {
  const columns = key.map((name) => `"${name}"`).join(', ') || 'rowid'
  const rows = target.query(`SELECT ${columns} FROM "${table}"`).values()
  return new Map(
    rows.map((row) => [
      JSON.stringify(row),
      { isShown: true, updated: Number.POSITIVE_INFINITY },
    ]),
  )
}

function insertRow(
  target: Database,
  table: { name: string; columns: TableColumn[]; key: string[] },
  values: Map<string, SQLQueryBindings>,
): number {
  const names = table.columns
    .map((column) => column.name)
    .filter((name) => values.has(name))
  const list = (each: (name: string) => string) => names.map(each).join(', ')
  return target
    .query(
      `INSERT OR IGNORE INTO "${table.name}" (${list((name) => `"${name}"`)})
       VALUES (${list(() => '?')})
       ON CONFLICT (${table.key.map((name) => `"${name}"`).join(', ')})
       DO UPDATE SET ${list((name) => `"${name}" = excluded."${name}"`)}`,
    )
    .run(...names.map((name) => values.get(name) ?? null)).changes
}

/** The newest migration a damaged database had, or null when it can't tell. */
export function newestMigration(
  reader: PageReader,
  schema: Schema,
): number | null {
  const table = schema.entries.find((entry) => entry.name === MIGRATIONS)
  if (!table) return null
  let newest: number | null = null
  for (const leaf of reader.tablePages(table.rootPage).leaves) {
    for (const row of reader.rows(leaf)) {
      const [, hash, createdAt] = row.read() ?? []
      // Nonsense must not pass for a migration of a newer Roo.
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) continue
      if (typeof createdAt !== 'number') continue
      newest = Math.max(newest ?? 0, createdAt)
    }
  }
  return newest
}

/** True when `sqlite` has every table and column the damaged file had. */
export function hasRoomFor(sqlite: Database, schema: Schema): boolean {
  return schema.entries
    .filter((entry) => entry.type === 'table')
    .filter(({ name, sql }) => !/^sqlite_/.test(name) && !/VIRTUAL/i.test(sql))
    .every(({ name, sql }) => {
      const has = new Set(tableColumns(sqlite, name).columns.map((c) => c.name))
      return (storedColumns(sql) ?? []).every((column) => has.has(column.name))
    })
}
