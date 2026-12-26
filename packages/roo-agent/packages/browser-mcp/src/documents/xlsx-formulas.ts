/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Spreadsheet formulas nobody has calculated yet: a workbook written by a
 * program has no results until Excel opens it. The reader shows the formula
 * then, which says more than an empty cell, but it is not a value: code that
 * takes values from the text has to leave it out.
 */

import { decodeXmlEntities } from './text'

const MAX_COLUMN = 16_384
const MAX_ROW = 1_048_576

/** Texts and quoted sheet names (skipped), or a cell, column or row reference. */
const REFERENCE =
  /"[^"]*"|'[^']*'|(?<![\w.$\\])(?:\$?[A-Z]{1,3}\$?[1-9]\d{0,6}|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?[1-9]\d{0,6}:\$?[1-9]\d{0,6})(?![\w.(!])/gi

interface CellPosition {
  column: number
  row: number
}

function positionOf(reference: string | undefined): CellPosition | undefined {
  const match = /^([A-Z]{1,3})(\d+)$/i.exec(reference ?? '')
  return match
    ? { column: columnNumber(match[1]), row: Number(match[2]) }
    : undefined
}

/** "A" -> 1, "AA" -> 27. */
function columnNumber(letters: string): number {
  let column = 0
  for (const letter of letters.toUpperCase())
    column = column * 26 + (letter.charCodeAt(0) - 64)
  return column
}

function columnLetters(column: number): string {
  let letters = ''
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26))
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters
  return letters
}

/** Excel counts on from the first row or column after the last. */
function moved(value: number, by: number, max: number): number {
  return ((((value - 1 + by) % max) + max) % max) + 1
}

/** The formula as Excel shows it `columns` to the right and `rows` further down. */
export function shiftFormula(
  formula: string,
  columns: number,
  rows: number,
): string {
  return formula.replace(REFERENCE, (reference) =>
    /^["']/.test(reference)
      ? reference
      : reference.replace(
          /(\$?)([A-Z]+|\d+)/gi,
          (part, fixed: string, name: string) => {
            if (fixed) return part
            return /\d/.test(name)
              ? String(moved(Number(name), rows, MAX_ROW))
              : columnLetters(moved(columnNumber(name), columns, MAX_COLUMN))
          },
        ),
  )
}

/**
 * Reads the formulas of one worksheet, cell by cell in their order. Of a
 * formula that was filled down only the first cell has the text; the others
 * refer to it.
 */
export function formulaReader(): (
  body: string,
  reference: string | undefined,
) => string | undefined {
  const shared = new Map<string, { formula: string; at: CellPosition }>()
  return (body, reference) => {
    const match = /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/.exec(body)
    if (!match) return undefined
    const formula = decodeXmlEntities(match[2] ?? '').trim()
    const group = /\bt="shared"/.test(match[1])
      ? /\bsi="(\d+)"/.exec(match[1])?.[1]
      : undefined
    const at = positionOf(reference)
    if (formula) {
      if (group && at) shared.set(group, { formula, at })
      return `=${formula}`
    }
    const first = group ? shared.get(group) : undefined
    if (!first || !at) return undefined
    return `=${shiftFormula(first.formula, at.column - first.at.column, at.row - first.at.row)}`
  }
}

/** The CSV text of the sheets with the cells that show a formula left empty. */
export function withoutFormulas(
  text: string,
  formulas: ReadonlySet<string> | undefined,
): string {
  if (!formulas) return text
  return text.replace(/"(?:[^"]|"")*"|[^,\n"]+/g, (cell) => {
    const value = cell.startsWith('"')
      ? cell.slice(1, -1).replace(/""/g, '"')
      : cell
    return formulas.has(value) ? '' : cell
  })
}
