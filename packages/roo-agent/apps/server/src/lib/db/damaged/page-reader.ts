/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Reads rows straight from the pages of a SQLite file.
 *
 * SQLite stops at the first damaged page it meets, which hides every row
 * behind that page. This reader steps over what it cannot read and carries on.
 * Rows are found in two ways:
 *
 *   1. through the tables' own page trees, as SQLite does;
 *   2. by looking at every page that no tree reaches.
 *
 * It sees the same version of each page as SQLite does (see wal-file).
 * It only reads. Format: https://www.sqlite.org/fileformat2.html
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { OverflowOwners } from './overflow-owners'
import { isPageSize, readWal, type WalContent } from './wal-file'

const FILE_HEADER_BYTES = 100
const SQLITE_MAGIC = 'SQLite format 3\0'
const TABLE_INTERIOR = 0x05
const TABLE_LEAF = 0x0d
const INDEX_INTERIOR = 0x02
const INDEX_LEAF = 0x0a
const PAGE_KINDS = new Set([
  INDEX_INTERIOR,
  TABLE_INTERIOR,
  INDEX_LEAF,
  TABLE_LEAF,
])
/** SQLite never uses the page that holds this byte. */
const LOCK_BYTE = 0x40000000

/** A text whose end is lost because the pages holding it are damaged. */
export class CutText {
  constructor(readonly bytes: Uint8Array) {}
}

/** A number that was on a lost page. */
export const LOST = Symbol('lost number')

export type CellValue =
  | string
  | number
  | null
  | Uint8Array
  | CutText
  | typeof LOST

export interface TableColumn {
  name: string
  type: string
  /** False when the column is NOT NULL. */
  nullable: boolean
  hasDefault: boolean
  /** The row's own number, which SQLite does not store among the values. */
  isRowId: boolean
}

/** A row that is only read when somebody wants it. */
export interface Row {
  rowId: number
  /**
   * The row's values, or null when it does not add up. A long value ends where
   * the row leads to a page that is not its own.
   */
  read: () => CellValue[] | null
  /**
   * For a row whose long text turned out to be broken: the part that surely
   * belongs to it. The row can lead into another one without any sign of it but
   * the broken text, and nothing tells where that began.
   */
  readCertain: () => CellValue[] | null
}

export interface SchemaEntry {
  type: string
  name: string
  rootPage: number
  sql: string
}

export interface Schema {
  entries: SchemaEntry[]
  /** The pages the list was read from. */
  pages: Set<number>
  /** False when a part of the list of tables could not be read. */
  whole: boolean
}

interface Cell {
  size: number
  /** The first bytes, which are on the table's own page. */
  local: Buffer
  /** The page the row continues on, or 0. */
  next: number
}

interface Chain {
  pages: number[]
  /** The pages add up to exactly the row's length. */
  intact: boolean
  /** The next page would be behind the end of the file. */
  leadsOutside: boolean
}

interface TablePages {
  leaves: number[]
  /** All pages of the tree, the leaves included. */
  pages: Set<number>
  /** False when a part of the tree could not be read. */
  whole: boolean
}

/** What an index holds: for each row its indexed values and its number. */
export interface IndexContent {
  entries: CellValue[][]
  /** All pages of the index, those of long values included. */
  pages: Set<number>
  whole: boolean
}

export class PageReader {
  readonly pageCount: number
  /** The log held newer changes that SQLite can't use any more. */
  readonly losesTransactions: boolean

  private readonly fd: number
  private readonly wal: WalContent | null
  private readonly pageSize: number
  private readonly usable: number
  private readonly filePages: number
  private readonly headerOk: boolean
  /** The tables' own pages; no row continues on one. */
  private treePages: ReadonlySet<number> = new Set()
  private readonly owners = new Map<number, OverflowOwners>()
  private free: ReadonlySet<number> | null = null
  /**
   * Set when rows lead to pages that can't be theirs. The file then holds pages
   * of different moments, as after a write that was cut off half-way, and a row
   * can continue in another one's text.
   */
  private mixesVersions: boolean
  /** A row led to a page that can't be its own. */
  private hasWrongLinks = false

  /**
   * `fallback` describes a healthy Roo database, for when the header is lost.
   * `hadHole` says that a log of this file was damaged before.
   */
  constructor(
    path: string,
    fallback: { pageSize: number; reservedBytes: number },
    hadHole = false,
  ) {
    this.fd = openSync(path, 'r')
    const header = Buffer.alloc(FILE_HEADER_BYTES)
    readSync(this.fd, header, 0, FILE_HEADER_BYTES, 0)
    this.wal = readWal(
      `${path}-wal`,
      headerPageSize(header) ?? fallback.pageSize,
    )

    // Page 1 in the log is newer than the one in the file.
    const newest = this.wal?.pages.get(1) ?? header
    const current = Buffer.from(newest.buffer, newest.byteOffset, 100)
    const pageSize = headerPageSize(current)
    this.headerOk = pageSize !== null
    this.pageSize = pageSize ?? this.wal?.pageSize ?? fallback.pageSize
    const reserved = this.headerOk ? current[20] : fallback.reservedBytes
    this.usable = this.pageSize - reserved
    this.filePages = Math.ceil(fstatSync(this.fd).size / this.pageSize)
    this.pageCount = Math.max(this.filePages, this.wal?.pageCount ?? 0)
    this.losesTransactions = this.wal?.losesTransactions ?? false
    // Some of the changes behind the hole can be in the file, others not.
    this.mixesVersions = hadHole || this.losesTransactions
  }

  close(): void {
    closeSync(this.fd)
  }

  /**
   * The tables and their first pages. When page 1 is lost, the rest of the list
   * is usually still on pages of its own.
   */
  readSchema(): Schema {
    const tree = this.tablePages(1)
    let whole = tree.whole
    const entries: SchemaEntry[] = []
    const add = (leaf: number) => {
      for (const row of this.rows(leaf)) {
        const entry = schemaEntry(row.read())
        if (entry) entries.push(entry)
        else whole = false
      }
    }
    for (const leaf of tree.leaves) add(leaf)
    const pagesRead = new Set(tree.pages)
    if (!tree.whole) {
      for (const leaf of this.strayLeaves(tree.pages)) {
        const rows = [...this.rows(leaf)].map((row) => schemaEntry(row.read()))
        if (rows.length === 0 || !rows.every(Boolean)) continue
        add(leaf)
        pagesRead.add(leaf)
      }
    }
    // Two first pages for one name: one of them is old, and which is unknown.
    const pages = new Map<string, Set<number>>()
    for (const { name, rootPage } of entries) {
      pages.set(name, (pages.get(name) ?? new Set()).add(rootPage))
    }
    const certain = entries.filter(({ name }) => pages.get(name)?.size === 1)
    return {
      entries: certain,
      pages: pagesRead,
      whole: whole && certain.length > 0,
    }
  }

  /** The pages holding a table's rows, in order, skipping unreadable parts. */
  tablePages(rootPage: number): TablePages {
    return this.treePagesOf(rootPage, TABLE_INTERIOR, TABLE_LEAF)
  }

  /** Reads an index, or a table that is stored like one. */
  indexContent(rootPage: number): IndexContent {
    const tree = this.treePagesOf(rootPage, INDEX_INTERIOR, INDEX_LEAF)
    const content = {
      entries: [],
      pages: new Set(tree.pages),
      whole: tree.whole,
    }
    for (const number of tree.pages) this.readIndexPage(number, content)
    return content
  }

  private readIndexPage(number: number, content: IndexContent): void {
    const page = this.page(number)
    const kind = page?.[0]
    if (!page || (kind !== INDEX_INTERIOR && kind !== INDEX_LEAF)) return
    const isLeaf = kind === INDEX_LEAF
    const { pointers, all } = this.cellPointers(page, 0, isLeaf ? 8 : 12)
    if (!all) content.whole = false
    for (const pointer of pointers) {
      const entry = attempt(() => {
        const { value, next } = readVarint(page, pointer + (isLeaf ? 0 : 4))
        const largest = Math.floor(((this.usable - 12) * 64) / 255) - 23
        const cell = this.cellAt(page, next, value, largest)
        const chain = this.chain(cell)
        for (const each of chain.pages) content.pages.add(each)
        return decodeRecord(this.payload(cell, chain.pages))
      }, null)
      if (entry) content.entries.push(entry)
      else content.whole = false
    }
  }

  private treePagesOf(
    rootPage: number,
    interior: number,
    leaf: number,
  ): TablePages {
    const leaves: number[] = []
    const seen = new Set<number>()
    let whole = true
    const visit = (pageNumber: number) => {
      if (seen.has(pageNumber)) {
        whole = false
        return
      }
      seen.add(pageNumber)
      const page = this.page(pageNumber)
      const at = pageNumber === 1 ? FILE_HEADER_BYTES : 0
      if (page?.[at] === leaf) {
        leaves.push(pageNumber)
        return
      }
      if (page?.[at] !== interior) {
        whole = false
        return
      }
      const { pointers, all } = this.cellPointers(page, at, 12)
      if (!all) whole = false
      for (const pointer of pointers) {
        if (pointer + 4 > this.usable) whole = false
        else visit(page.readUInt32BE(pointer))
      }
      visit(page.readUInt32BE(at + 8))
    }
    visit(rootPage)
    return { leaves, pages: seen, whole }
  }

  /**
   * Table pages that no known tree reaches and that are not marked as free.
   * Free pages still hold rows the user deleted, so they stay out.
   */
  *strayLeaves(known: ReadonlySet<number>): Generator<number> {
    const free = this.freePages()
    for (let number = 2; number <= this.pageCount; number += 1) {
      if (known.has(number) || free.has(number)) continue
      if (this.page(number)?.[0] === TABLE_LEAF) yield number
    }
  }

  /** Table pages that are marked as free. */
  freeLeaves(known: ReadonlySet<number>): number[] {
    return [...this.freePages()].filter(
      (number) => !known.has(number) && this.page(number)?.[0] === TABLE_LEAF,
    )
  }

  /**
   * True when a row leads to a page of another one, or a page belongs to
   * nothing. The file then holds pages of different moments, or lost the way
   * to a part of its rows. Call after `noteOverflow`.
   */
  hasLooseEnds(known: ReadonlySet<number>): boolean {
    if (this.hasWrongLinks) return true
    const free = this.freePages()
    const owners = new Set(this.owners.values())
    for (let number = 2; number <= this.pageCount; number += 1) {
      if (known.has(number) || free.has(number)) continue
      if ([...owners].some((each) => each.has(number))) continue
      if (number === Math.floor(LOCK_BYTE / this.pageSize) + 1) continue
      const page = this.page(number)
      // An index holds nothing that its table does not have.
      if (page?.[0] === INDEX_INTERIOR || page?.[0] === INDEX_LEAF) continue
      return true
    }
    return false
  }

  /** Says that the file holds pages of different moments. */
  noteVersions(): void {
    this.mixesVersions = true
  }

  /**
   * Notes which overflow pages the rows of these leaves lead to, so that a row
   * read later gets only its own. Leaves that are in no tree come second.
   */
  noteOverflow(
    leaves: readonly number[],
    treePages: ReadonlySet<number>,
    before?: OverflowOwners,
  ): OverflowOwners {
    this.treePages = treePages
    const owners = new OverflowOwners(before)
    for (const leaf of leaves) {
      this.owners.set(leaf, owners)
      const page = this.page(leaf)
      if (!page) continue
      const at = leaf === 1 ? FILE_HEADER_BYTES : 0
      for (const pointer of this.cellPointers(page, at, 8).pointers) {
        const chain = attempt(() => this.chain(this.cell(page, pointer)), null)
        if (!chain) continue
        const isNew = owners.add(chain.pages, chain.intact)
        const isPossible = chain.pages.every(
          (number) => !treePages.has(number) && !this.freePages().has(number),
        )
        const isExplained = chain.intact || this.endsInDamage(chain)
        if (!isNew || !isPossible || !isExplained) {
          this.mixesVersions = true
          this.hasWrongLinks = true
        }
      }
    }
    return owners
  }

  /** The rows of one table page. */
  *rows(leaf: number): Generator<Row> {
    const page = this.page(leaf)
    const at = leaf === 1 ? FILE_HEADER_BYTES : 0
    if (page?.[at] !== TABLE_LEAF) return
    const { pointers, all } = this.cellPointers(page, at, 8)
    for (const pointer of pointers) yield this.row(leaf, page, pointer)
    if (!all)
      yield { rowId: Number.NaN, read: () => null, readCertain: () => null }
  }

  private page(number: number): Buffer | null {
    if (!Number.isInteger(number) || number < 1) return null
    const logged = this.wal?.pages.get(number)
    if (logged) {
      return Buffer.from(logged.buffer, logged.byteOffset, logged.byteLength)
    }
    if (number > this.filePages) return null
    const page = Buffer.alloc(this.pageSize)
    const read = readSync(
      this.fd,
      page,
      0,
      this.pageSize,
      (number - 1) * this.pageSize,
    )
    return read > 0 ? page : null
  }

  private cellPointers(page: Buffer, at: number, headerBytes: number) {
    const first = at + headerBytes
    const room = Math.floor((this.usable - first) / 2)
    const count = page.readUInt16BE(at + 3)
    const pointers = Array.from({ length: Math.min(count, room) }, (_, index) =>
      page.readUInt16BE(first + index * 2),
    )
    return { pointers, all: count <= room }
  }

  private row(leaf: number, page: Buffer, pointer: number): Row {
    return {
      rowId: attempt(
        () => readVarint(page, readVarint(page, pointer).next).value,
        Number.NaN,
      ),
      read: () =>
        attempt(() => {
          const cell = this.cell(page, pointer)
          if (cell.size < 2) return null
          const { pages } = this.ownPages(leaf, cell)
          return decodeRecord(this.payload(cell, pages))
        }, null),
      readCertain: () =>
        attempt(() => {
          const cell = this.cell(page, pointer)
          if (cell.size < 2) return null
          const chain = this.ownPages(leaf, cell)
          const isOwn =
            !chain.pages.some((number) => this.mayBeNewer(number)) &&
            this.isOwnText(cell, chain)
          return decodeRecord(this.payload(cell, isOwn ? chain.pages : []))
        }, null),
    }
  }

  /**
   * True when the pages of a row with a broken text are its own all the same,
   * because the damage itself can be seen: JSON holds no control characters.
   * Pages of another row look healthy. Only their last one holds more than
   * text, and it can end somewhere else.
   */
  private isOwnText(cell: Cell, chain: Chain): boolean {
    if (this.mixesVersions) return false
    if (!chain.intact) return this.endsInDamage(chain)
    const payload = this.payload(cell, chain.pages)
    const values = recordValues(payload)
    const longest = Math.max(...values.map((value) => value.length))
    const start = values.find((value) => value.length === longest)?.at ?? 0
    const text = payload.subarray(start, start + longest)
    const endsAsList = text.toString('latin1', text.length - 2) === '}]'
    const lastPage = (chain.pages.length - 1) * (this.usable - 4)
    const beforeLastPage = cell.local.length + lastPage - start
    return text
      .subarray(0, endsAsList ? text.length : Math.max(0, beforeLastPage))
      .some((byte) => byte < 0x20)
  }

  /** True when a row's pages stop because the file does, or at a lost page. */
  private endsInDamage({ pages, leadsOutside }: Chain): boolean {
    const last = this.page(pages.at(-1) ?? 0)
    // A page of a table or an index begins with its kind, never with a link.
    if (leadsOutside) return !last || !PAGE_KINDS.has(last[0])
    return !!last?.every((byte) => byte === 0)
  }

  /** The pages of a row up to the first one that is not its own. */
  private ownPages(leaf: number, cell: Cell): Chain {
    const chain = this.chain(cell)
    const owners = this.owners.get(leaf)
    const isFree = this.freePages().has(leaf)
    const end = chain.pages.findIndex(
      (number) =>
        this.treePages.has(number) ||
        (this.freePages().has(number) && !isFree) ||
        owners?.belongsTo(number, chain) === false,
    )
    return end < 0
      ? chain
      : {
          pages: chain.pages.slice(0, end),
          intact: false,
          leadsOutside: false,
        }
  }

  /** Where a row's bytes are: the first ones on the page, the rest elsewhere. */
  private cell(page: Buffer, pointer: number): Cell {
    const length = readVarint(page, pointer)
    const start = readVarint(page, length.next).next
    return this.cellAt(page, start, length.value, this.usable - 35)
  }

  private cellAt(
    page: Buffer,
    start: number,
    size: number,
    largest: number,
  ): Cell {
    if (size <= largest) {
      if (start + size > this.usable) throw new RangeError('row leaves page')
      return { size, local: page.subarray(start, start + size), next: 0 }
    }
    const smallest = Math.floor(((this.usable - 12) * 32) / 255) - 23
    const wanted = smallest + ((size - smallest) % (this.usable - 4))
    const end = start + (wanted <= largest ? wanted : smallest)
    if (end + 4 > this.usable) throw new RangeError('row leaves page')
    if (size > this.pageCount * this.pageSize) throw new RangeError('row size')
    return {
      size,
      local: page.subarray(start, end),
      next: page.readUInt32BE(end),
    }
  }

  /** The pages a row continues on, as far as they lead. */
  private chain(cell: Cell): Chain {
    const wanted = Math.ceil(
      (cell.size - cell.local.length) / (this.usable - 4),
    )
    const pages = new Set<number>()
    let next = cell.next
    while (pages.size < wanted && !pages.has(next)) {
      const overflow = this.page(next)
      if (!overflow) break
      pages.add(next)
      next = overflow.readUInt32BE(0)
    }
    const intact = pages.size === wanted && next === 0
    const numbers = [...pages]
    // The last page leads nowhere; if it does, it is another row's page.
    if (pages.size === wanted && !intact) numbers.pop()
    const leadsOutside = pages.size < wanted && next > this.pageCount
    return { pages: numbers, intact, leadsOutside }
  }

  /** A row's bytes; shorter than its size when some of its pages are lost. */
  private payload(cell: Cell, pages: readonly number[]): Buffer {
    const parts = [cell.local]
    let missing = cell.size - cell.local.length
    for (const number of pages) {
      const page = this.page(number)
      if (!page) break
      const part = page.subarray(4, 4 + Math.min(this.usable - 4, missing))
      parts.push(part)
      missing -= part.length
    }
    return Buffer.concat(parts)
  }

  /** True for a page the main file holds in a later version than the log. */
  private mayBeNewer(number: number): boolean {
    if (!this.wal || this.wal.pages.has(number)) return false
    return this.wal.pagesBehindDamage.has(number)
  }

  /** Pages SQLite marked as unused. */
  private freePages(): ReadonlySet<number> {
    this.free ??= this.listedFreePages() ?? this.likelyFreePages()
    return this.free
  }

  /** The list page 1 leads to, or null when a part of it is lost. */
  private listedFreePages(): Set<number> | null {
    const first = this.headerOk ? this.page(1) : null
    if (!first) return null
    const free = new Set<number>()
    let trunk = first.readUInt32BE(32)
    while (trunk > 0 && !free.has(trunk)) {
      const listed = this.freeTrunk(trunk)
      if (!listed) return null
      free.add(trunk)
      for (const number of listed.pages) free.add(number)
      trunk = listed.next
    }
    return free.size === first.readUInt32BE(36) ? free : null
  }

  /** Without the way in, the pages of that list still look like nothing else. */
  private likelyFreePages(): Set<number> {
    const free = new Set<number>()
    for (let number = 2; number <= this.pageCount; number += 1) {
      const listed = this.freeTrunk(number)
      if (!listed || listed.pages.length === 0) continue
      free.add(number)
      for (const page of listed.pages) free.add(page)
    }
    return free
  }

  private freeTrunk(number: number) {
    const page = this.page(number)
    if (!page) return null
    const next = page.readUInt32BE(0)
    const count = page.readUInt32BE(4)
    if (next > this.pageCount || count > this.usable / 4 - 2) return null
    const pages = Array.from({ length: count }, (_, index) =>
      page.readUInt32BE(8 + index * 4),
    )
    const valid = pages.every((entry) => entry > 1 && entry <= this.pageCount)
    return valid && new Set(pages).size === count ? { next, pages } : null
  }
}

/** Random bytes can point anywhere; what does not add up is lost. */
function attempt<T>(read: () => T, otherwise: T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof RangeError) return otherwise
    throw error
  }
}

/** One line of the list of tables, or null when the row is something else. */
function schemaEntry(row: CellValue[] | null): SchemaEntry | null {
  if (row?.length !== 5) return null
  const [type, name, table, rootPage, sql] = row
  if (typeof rootPage !== 'number') return null
  if (sql !== null && typeof sql !== 'string') return null
  // A table's name is there three times; two that agree beat a broken one.
  const [, defined] =
    /^CREATE (?:VIRTUAL )?TABLE ["'`[]?(\w+)/i.exec(sql ?? '') ?? []
  if (defined && (defined === name || defined === table)) {
    return { type: 'table', name: defined, rootPage, sql: sql ?? '' }
  }
  if (typeof type !== 'string' || typeof name !== 'string') return null
  if (!['table', 'index', 'trigger', 'view'].includes(type)) return null
  if (typeof table !== 'string') return null
  return { type, name, rootPage, sql: sql ?? '' }
}

/** True when a row has the number and types of values a table would store. */
export function fitsTable(
  row: readonly CellValue[],
  columns: readonly TableColumn[],
): boolean {
  if (row.length > columns.length) return false
  return columns.every((column, index) => {
    const value = row[index]
    if (column.isRowId) return value === null
    // Rows written before a column was added simply end earlier.
    if (value === undefined) return column.nullable || column.hasDefault
    if (value === null) return column.nullable
    const isText = typeof value === 'string' || value instanceof CutText
    switch (column.type.toLowerCase()) {
      case '':
        return true
      case 'text':
        return isText
      case 'blob':
        return value instanceof Uint8Array
      case 'integer':
        return value === LOST || Number.isInteger(value)
      default:
        return value === LOST || typeof value === 'number'
    }
  })
}

function headerPageSize(header: Buffer): number | null {
  if (header.toString('latin1', 0, 16) !== SQLITE_MAGIC) return null
  const stored = header.readUInt16BE(16)
  const size = stored === 1 ? 65536 : stored
  return isPageSize(size) ? size : null
}

function readVarint(
  bytes: Buffer,
  at: number,
): { value: number; next: number } {
  let value = 0
  for (let index = 0; index < 8; index += 1) {
    const byte = bytes.readUInt8(at + index)
    value = value * 128 + (byte & 0x7f)
    if (byte < 0x80) return { value, next: at + index + 1 }
  }
  value = value * 256 + bytes.readUInt8(at + 8)
  return { value, next: at + 9 }
}

function decodeRecord(payload: Buffer): CellValue[] {
  return recordValues(payload).map(({ at, serial, length }) =>
    decodeValue(payload, at, serial, length),
  )
}

/** Where a record's values are, and their types. */
function recordValues(payload: Buffer) {
  const header = readVarint(payload, 0)
  if (header.value > payload.length) throw new RangeError('record header')
  const values: Array<{ at: number; serial: number; length: number }> = []
  let at = header.next
  let body = header.value
  while (at < header.value) {
    const serial = readVarint(payload, at)
    at = serial.next
    const length = valueLength(serial.value)
    values.push({ at: body, serial: serial.value, length })
    body += length
  }
  return values
}

function valueLength(serial: number): number {
  if (serial >= 12) return Math.floor((serial - 12) / 2)
  if (serial === 10 || serial === 11) throw new RangeError('reserved type')
  return [0, 1, 2, 3, 4, 6, 8, 8, 0, 0][serial]
}

function decodeValue(
  payload: Buffer,
  at: number,
  serial: number,
  length: number,
): CellValue {
  // These three have no bytes of their own, so they survive a lost row end.
  if (serial === 0) return null
  if (serial === 8) return 0
  if (serial === 9) return 1
  const isText = serial >= 13 && serial % 2 === 1
  if (at + length > payload.length) {
    return isText ? new CutText(payload.subarray(at)) : LOST
  }
  if (isText) {
    const bytes = payload.subarray(at, at + length)
    try {
      return new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes)
    } catch {
      return new CutText(bytes)
    }
  }
  if (serial >= 12) return payload.subarray(at, at + length)
  if (serial === 7) return payload.readDoubleBE(at)
  return length === 8
    ? Number(payload.readBigInt64BE(at))
    : payload.readIntBE(at, length)
}
