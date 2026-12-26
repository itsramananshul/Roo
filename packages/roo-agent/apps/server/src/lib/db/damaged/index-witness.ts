/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The indexes of a table name every row a second time. When a page of the table
 * is lost or old, they still tell which rows there should be, and which were
 * deleted.
 */

import type { Database } from 'bun:sqlite'
import type { CellValue, IndexContent } from './page-reader'

type Values = ReadonlyMap<string, CellValue>

interface Index {
  columns: string[]
  /** Each entry as text: the indexed values and the row's number. */
  entries: Set<string>
  /** Entries whose row was not met yet. */
  open: Map<string, CellValue[]>
  /** The highest number in the first column. */
  latest: number
  whole: boolean
}

export class IndexWitness {
  /** The index of the table's key; it has the row's key in front. */
  private readonly keyIndex: Index | undefined
  private readonly indexes: Index[]
  private readonly met = new Set<CellValue>()

  /** `target` has the same tables, and says what each index is about. */
  constructor(
    table: { name: string; key: readonly string[] },
    contents: ReadonlyMap<string, IndexContent>,
    target: Database,
  ) {
    const names = target
      .query<{ name: string }, []>(
        `SELECT name FROM pragma_index_list('${table.name}') WHERE partial = 0`,
      )
      .all()
    this.indexes = names.flatMap(({ name }) => {
      const content = contents.get(name)
      if (!content) return []
      const columns = target
        .query<{ name: string }, []>(`PRAGMA index_info("${name}")`)
        .all()
      return [
        readIndex(
          columns.map((column) => column.name),
          content,
        ),
      ]
    })
    this.keyIndex = this.indexes.find(
      ({ columns }) => columns.join() === table.key.join(),
    )
  }

  /** True when the index of the table's key could be read to its end. */
  isReliable(): boolean {
    return this.keyIndex?.whole === true
  }

  /** True when the index of the table's key has this row. */
  names(rowId: number, values: Values): boolean {
    const { keyIndex } = this
    return keyIndex?.entries.has(entryOf(keyIndex, rowId, values)) === true
  }

  /**
   * Ticks a row off. False when an index has it with other values or not at
   * all: one of the two is older than the other.
   */
  tick(rowId: number, values: Values): boolean {
    this.met.add(rowId)
    let agrees = true
    for (const index of this.indexes) {
      const entry = entryOf(index, rowId, values)
      index.open.delete(entry)
      if (index.whole && !index.entries.has(entry)) agrees = false
    }
    return agrees
  }

  /** Ticks off a row of which only the key is certain. */
  tickKey(rowId: number, values: Values): void {
    this.met.add(rowId)
    this.keyIndex?.open.delete(entryOf(this.keyIndex, rowId, values))
  }

  /** The keys of rows that nobody ticked off. */
  missingKeys(): CellValue[][] {
    const open = [...(this.keyIndex?.open.values() ?? [])]
    return open
      .map((entry) => entry.slice(0, -1))
      .filter((key) => key.every((value) => typeof value === 'string'))
  }

  /** True when an index has a row that nobody ticked off. */
  hasMissing(): boolean {
    return this.indexes.some((index) =>
      [...index.open.values()].some(
        (entry) =>
          index === this.keyIndex || !this.met.has(entry.at(-1) ?? null),
      ),
    )
  }

  /** The same for one row. */
  isMissing(rowId: number, values: Values): boolean {
    const { keyIndex } = this
    return keyIndex?.open.has(entryOf(keyIndex, rowId, values)) === true
  }

  /**
   * True when a row found outside the table was deleted, or is an old version:
   * no index has it, although they have later ones. If they lacked it because
   * they are old themselves, it would be later than all they have.
   */
  isGone(rowId: number, values: Values, timeColumn: string): boolean {
    const times = this.indexes.find(({ columns }) => columns[0] === timeColumn)
    if (!this.isReliable() || !times?.whole) return false
    if (this.names(rowId, values)) return false
    if (times.entries.has(entryOf(times, rowId, values))) return false
    const time = values.get(timeColumn)
    return typeof time === 'number' && time <= times.latest
  }
}

function readIndex(columns: string[], content: IndexContent): Index {
  const open = new Map<string, CellValue[]>()
  const rowIds = new Set<CellValue>()
  let { whole } = content
  let latest = Number.NEGATIVE_INFINITY
  for (const entry of content.entries) {
    const [first] = entry
    const rowId = entry.at(-1) ?? null
    // Every row is there once, or one of the pages is not this index's own.
    if (entry.length !== columns.length + 1 || rowIds.has(rowId)) {
      whole = false
      continue
    }
    rowIds.add(rowId)
    open.set(JSON.stringify(entry), entry)
    if (typeof first === 'number') latest = Math.max(latest, first)
  }
  return { columns, entries: new Set(open.keys()), open, latest, whole }
}

function entryOf(index: Index, rowId: number, values: Values): string {
  const indexed = index.columns.map((name) => values.get(name) ?? null)
  return JSON.stringify([...indexed, rowId])
}
