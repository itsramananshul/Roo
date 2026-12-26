/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Text extraction for Office Open XML files (DOCX, XLSX, PPTX).
 *
 * All three are zips of XML parts. Reading the XML directly with JSZip keeps
 * this dependency-light and fast; the goal is faithful text for a model, not
 * a round-trippable document model, so formatting is dropped and structure
 * (paragraphs, table rows, sheet cells, slide boundaries) is kept as plain
 * text layout.
 */

import JSZip from 'jszip'
import { decodeXmlEntities, normalizeWhitespace } from './text'
import { type DateStyles, dateText, parseDateStyles } from './xlsx-dates'
import { formulaReader } from './xlsx-formulas'

export interface OfficeText {
  text: string
  /** Slides for PPTX, sheets for XLSX; undefined for DOCX. */
  parts?: number
  /** Formulas that stand in the text of an XLSX because the file has no result for them. */
  formulas?: ReadonlySet<string>
}

export async function extractDocx(bytes: Uint8Array): Promise<OfficeText> {
  const zip = await JSZip.loadAsync(bytes)
  const documentXml = await zip.file('word/document.xml')?.async('string')
  if (!documentXml) throw new Error('not a Word document (no document.xml)')
  return { text: wordXmlToText(documentXml) }
}

export async function extractPptx(bytes: Uint8Array): Promise<OfficeText> {
  const zip = await JSZip.loadAsync(bytes)
  const slides = Object.keys(zip.files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => trailingNumber(a) - trailingNumber(b))
  const parts: string[] = []
  for (const [index, path] of slides.entries()) {
    const xml = await zip.file(path)?.async('string')
    if (!xml) continue
    const text = markupToText(xml)
    parts.push(`--- Slide ${index + 1} ---\n${text}`)
  }
  return { text: parts.join('\n\n'), parts: slides.length }
}

export async function extractXlsx(bytes: Uint8Array): Promise<OfficeText> {
  const zip = await JSZip.loadAsync(bytes)
  const sharedXml = await zip.file('xl/sharedStrings.xml')?.async('string')
  const sharedStrings = sharedXml ? parseSharedStrings(sharedXml) : []
  const dates = parseDateStyles(
    await zip.file('xl/styles.xml')?.async('string'),
    await zip.file('xl/workbook.xml')?.async('string'),
  )
  const sheets = await listSheets(zip)
  const parts: string[] = []
  const formulas = new Set<string>()
  for (const sheet of sheets) {
    const xml = await zip.file(sheet.path)?.async('string')
    if (!xml) continue
    const rows = parseWorksheet(xml, sharedStrings, dates, formulas)
    const csv = rows.map((row) => row.map(csvCell).join(',')).join('\n')
    parts.push(`--- Sheet: ${sheet.name} ---\n${csv}`)
  }
  return {
    text: parts.join('\n\n'),
    parts: sheets.length,
    ...(formulas.size > 0 && { formulas }),
  }
}

function trailingNumber(path: string): number {
  return Number(path.match(/(\d+)\.xml$/)?.[1] ?? 0)
}

/** Workbook order and names, resolved through the workbook relationships. */
async function listSheets(
  zip: JSZip,
): Promise<Array<{ name: string; path: string }>> {
  const workbook = await zip.file('xl/workbook.xml')?.async('string')
  const rels = await zip.file('xl/_rels/workbook.xml.rels')?.async('string')
  const targets = new Map<string, string>()
  for (const match of rels?.matchAll(/<Relationship\b[^>]*>/g) ?? []) {
    const tag = match[0]
    const id = /\bId="([^"]*)"/.exec(tag)?.[1]
    const target = /\bTarget="([^"]*)"/.exec(tag)?.[1]
    if (id && target) {
      const normalized = target.startsWith('/')
        ? target.slice(1)
        : `xl/${target.replace(/^\.\//, '')}`
      targets.set(id, normalized)
    }
  }
  const sheets: Array<{ name: string; path: string }> = []
  for (const match of workbook?.matchAll(/<sheet\b[^>]*>/g) ?? []) {
    const tag = match[0]
    const name = decodeXmlEntities(/\bname="([^"]*)"/.exec(tag)?.[1] ?? '')
    const relId = /\br:id="([^"]*)"/.exec(tag)?.[1]
    const path = relId ? targets.get(relId) : undefined
    if (path && zip.file(path)) sheets.push({ name: name || path, path })
  }
  if (sheets.length > 0) return sheets
  // Fallback for workbooks without usable relationships.
  return Object.keys(zip.files)
    .filter((path) => /^xl\/worksheets\/sheet\d+\.xml$/.test(path))
    .sort((a, b) => trailingNumber(a) - trailingNumber(b))
    .map((path, index) => ({ name: `Sheet${index + 1}`, path }))
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = []
  for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    strings.push(runText(si[1] ?? ''))
  }
  return strings
}

/** Concatenated `<t>` runs, skipping phonetic hints (`<rPh>`). */
function runText(xml: string): string {
  return [
    ...xml
      .replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
      .matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g),
  ]
    .map((match) => decodeXmlEntities(match[1] ?? ''))
    .join('')
}

/** Column index from a cell reference such as "C7" (A=0). */
function columnIndex(reference: string): number | undefined {
  const letters = /^([A-Z]+)\d+$/i.exec(reference)?.[1]?.toUpperCase()
  if (!letters) return undefined
  let index = 0
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64)
  return index - 1
}

/** Max columns kept per row; a stray far-right cell must not explode a row into thousands of commas. */
const MAX_COLUMNS = 200

/**
 * Rows of cell text. Cells are placed by their `r` reference so sparse rows
 * keep their columns aligned; formulas contribute their cached value, or
 * themselves when the file has none (those are added to `formulas`).
 */
function parseWorksheet(
  xml: string,
  sharedStrings: string[],
  dates: DateStyles,
  formulas: Set<string>,
): string[][] {
  const rows: string[][] = []
  const readFormula = formulaReader()
  for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = []
    let nextColumn = 0
    for (const cell of (row[1] ?? '').matchAll(
      /<c\b([^>]*?)\/>|<c\b([^>]*)>([\s\S]*?)<\/c>/g,
    )) {
      const attributes = cell[1] ?? cell[2] ?? ''
      const body = cell[3] ?? ''
      const reference = /\br="([^"]*)"/.exec(attributes)?.[1]
      const column = reference ? columnIndex(reference) : undefined
      const position = column ?? nextColumn
      nextColumn = position + 1
      if (position >= MAX_COLUMNS) continue
      while (cells.length < position) cells.push('')
      const formula = readFormula(body, reference)
      if (formula && !hasResult(attributes, body)) {
        cells[position] = formula
        formulas.add(formula)
      } else {
        cells[position] = cellValue(attributes, body, sharedStrings, dates)
      }
    }
    if (cells.some((value) => value.trim().length > 0)) rows.push(cells)
  }
  return rows
}

/**
 * Whether a formula cell holds its result. Some programs write an empty value
 * for a formula nobody has calculated yet; only a text result can be empty.
 */
function hasResult(attributes: string, body: string): boolean {
  if (/<v>[^<]*\S[^<]*<\/v>/.test(body)) return true
  return /\bt="str"/.test(attributes) && /<v\s*\/>|<v>/.test(body)
}

/**
 * Display text of one `<c>` cell: shared string, inline string, boolean, date
 * or raw value.
 */
function cellValue(
  attributes: string,
  body: string,
  sharedStrings: readonly string[],
  dates: DateStyles,
): string {
  const type = /\bt="([^"]*)"/.exec(attributes)?.[1]
  const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
  if (type === 's') return sharedStrings[Number(raw ?? -1)] ?? ''
  if (type === 'inlineStr') return runText(body)
  if (type === 'b') return raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : ''
  if (raw === undefined) return ''
  if (type === undefined || type === 'n') {
    const style = Number(/\bs="(\d+)"/.exec(attributes)?.[1] ?? 0)
    const date = dateText(raw, style, dates)
    if (date !== undefined) return date
  }
  return decodeXmlEntities(raw)
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/** WordprocessingML to text. */
function wordXmlToText(xml: string): string {
  return markupToText(
    xml
      .replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, '')
      // Where a paragraph has its tab stops, not a tab in its text.
      .replace(/<w:tabs>[\s\S]*?<\/w:tabs>/g, '')
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:cr\b[^>]*\/>/g, '\n'),
  )
}

/**
 * The text of the markup that Word (`w:`) and slides (`a:`) lay out alike: a
 * line for each paragraph and table row, a tab between the cells of a row, an
 * empty line after a table.
 */
function markupToText(xml: string): string {
  const text = xml
    .replace(/<[wa]:br\b[^>]*\/>/g, '\n')
    .replace(/<[wa]:p\b[^>]*\/>|<\/[wa]:p>/g, '</p>')
    .replace(/<\/[wa]:(tc|tr|tbl)>/g, '</$1>')
    // Bookmarks and the like may stand between the ends of a paragraph and
    // its cell, so only the ends that make the layout stay.
    .replace(/<(?!\/(?:p|tc|tr|tbl)>)[^>]+>/g, '')
    // Every cell ends with a paragraph; its line break would put each cell of
    // a row on a line of its own.
    .replace(/(?<!<\/p>)(?:<\/p>\s*)+<\/tc>/g, '\t')
    .replace(/<\/tc>/g, '\t')
    .replace(/<[^>]+>/g, '\n')
  const lines = decodeXmlEntities(text)
  // An empty first cell is a column too, also in the first row.
  const start = Math.max(0, lines.search(/\S/))
  const indent = lines.slice(lines.lastIndexOf('\n', start) + 1, start)
  return indent.replace(/[^\t]/g, '') + normalizeWhitespace(lines)
}
