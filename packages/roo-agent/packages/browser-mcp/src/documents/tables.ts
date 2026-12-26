/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Tables of web pages, Word files and slides as text: a line for each row and
 * a tab between its cells. An empty cell keeps its place, also one that is
 * merged with its neighbour, so that every value stays in its own column.
 */

import { normalizeWhitespace } from './text'

/** A line break inside a cell; "\n" would start the next row. */
export const CELL_BREAK = '\u2028'

/** The text with every line break, for whoever does not care about cells. */
export const withLineBreaks = (text: string) =>
  text.replaceAll(CELL_BREAK, '\n')

/** Merged cells wider or higher than that only fill the page. */
const MAX_SPAN = 40
/** Two cells with so many lines are columns of a page, not of a table. */
const PAGE_LINES = 10

interface Cell {
  text: string
  /** There is another table in it. */
  nested: boolean
  across: number
  down: number
}

interface Table {
  /** Text between the rows, like a caption. */
  before: string
  rows: Cell[][]
}

const linesOf = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())

/** Every row with a cell for each column. */
function columns(rows: readonly Cell[][]): Cell[][] {
  const empty = { text: '', nested: false, across: 1, down: 1 }
  /** How many more rows a merged cell covers, by its column. */
  const covered: number[] = []
  return rows.map((row) => {
    const filled: Cell[] = []
    const skip = () => {
      while (covered[filled.length] > 0) {
        covered[filled.length] -= 1
        filled.push(empty)
      }
    }
    for (const cell of row) {
      skip()
      for (let at = 0; at < cell.across; at++) {
        covered[filled.length] = cell.down - 1
        filled.push(at === 0 ? cell : empty)
      }
    }
    skip()
    return filled
  })
}

/** "Phone" above "555 ..." in every cell of a row: a form, no page. */
const areFields = (cells: ReadonlyArray<readonly string[]>) =>
  cells.every((lines) => lines.length === 0 || lines.length === 2)

function rowText(row: readonly Cell[], isOnly: boolean): string {
  const cells = row.map((cell) => linesOf(cell.text))
  const long = cells.filter((lines) => lines.length > 1)
  if (
    row.some((cell) => cell.nested) ||
    cells.filter((lines) => lines.length > 0).length === 1
      ? long.length > 0
      : long.length > 1 &&
        ((isOnly && !areFields(cells)) || long.flat().length > PAGE_LINES)
  )
    // Side by side on the page, one after the other as text.
    return cells
      .filter((lines) => lines.length > 0)
      .map((lines) => lines.join('\n'))
      .join(row.some((cell) => cell.nested) ? '\n\n' : '\n')
  return cells
    .map((lines) => lines.map((line) => line.trim()).join(CELL_BREAK))
    .join('\t')
    .trimEnd()
}

function tableText({ before, rows }: Table): string {
  const lines = columns(rows).map((row) => rowText(row, rows.length === 1))
  return `${[...linesOf(before), ...lines].join('\n')}\n\n`
}

const spanOf = (attributes: string, name: string) => {
  const span = Number(
    new RegExp(`\\b${name}\\s*=\\s*["']?(\\d+)`, 'i').exec(attributes)?.[1],
  )
  return span > 1 ? Math.min(span, MAX_SPAN) : 1
}

/**
 * Lays out the `<table>`, `<tr>` and `<td>` of a markup, whose other tags
 * `toText` turns into text.
 */
export function layOutTables(
  markup: string,
  toText: (markup: string, inTable: boolean) => string,
): string {
  let text = ''
  const open: Array<Table & { cell?: Cell }> = []
  const write = (part: string, isTable = false) => {
    const table = open.at(-1)
    const on = (before: string) =>
      before + (isTable && !/(?:^|\n)[ \t]*$/.test(before) ? '\n' : '') + part
    if (!table) text = on(text)
    else if (!table.cell) table.before = on(table.before)
    else {
      table.cell.text = on(table.cell.text)
      table.cell.nested ||= isTable
    }
  }
  const close = () => {
    const table = open.pop()
    if (table) write(tableText(table), true)
  }
  let end = 0
  for (const tag of markup.matchAll(
    /<(\/?)(table|tr|t[dh])\b([^>]{0,2000})>/gi,
  )) {
    write(toText(markup.slice(end, tag.index), open.length > 0))
    end = tag.index + tag[0].length
    const [, isEnd, name, attributes] = tag
    const table = open.at(-1)
    if (/^table$/i.test(name)) {
      if (isEnd) close()
      else open.push({ before: '', rows: [] })
    } else if (table) {
      // An end tag may be missing: the next cell or row ends this one.
      table.cell = undefined
      if (isEnd) continue
      if (/^tr$/i.test(name)) table.rows.push([])
      else {
        table.cell = {
          text: '',
          nested: false,
          across: spanOf(attributes, 'colspan'),
          down: spanOf(attributes, 'rowspan'),
        }
        if (table.rows.length === 0) table.rows.push([])
        table.rows.at(-1)?.push(table.cell)
      }
    } else if (isEnd) {
      // A piece of a page may have the cells without their table.
      write(/^tr$/i.test(name) ? '\n' : '\t')
    }
  }
  write(toText(markup.slice(end), open.length > 0))
  while (open.length > 0) close()
  return text
}

/** Like normalizeWhitespace(), but the first row keeps its empty first cell. */
export function normalizeTables(text: string): string {
  const start = Math.max(0, text.search(/\S/))
  const indent = text.slice(text.lastIndexOf('\n', start) + 1, start)
  return indent.replace(/[^\t]/g, '') + normalizeWhitespace(text)
}
