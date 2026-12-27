import ExcelJS from 'exceljs'

/**
 * Tabular serialization shared by `extract`, `document_csv` and
 * `document_xlsx`. Everything here is pure (no browser, no filesystem), so the
 * formats can be unit-tested and the tools only decide what to write and where.
 */

/**
 * A string is always literal text, whatever it starts with: it may be copied
 * from a page. Only `{ formula }` becomes a live formula.
 */
export type CellValue = string | number | boolean | null | { formula: string }

export interface TabularSheet {
  name: string
  header?: string[]
  rows: CellValue[][]
  /** Column widths in characters; missing entries are sized from the content. */
  widths?: number[]
  /** Keeps the header row visible while scrolling. Defaults to true when there is a header. */
  freezeHeader?: boolean
}

const MIN_AUTO_WIDTH = 6
const MAX_AUTO_WIDTH = 60
const AUTO_WIDTH_SAMPLE_ROWS = 500
const MAX_SHEET_NAME_LENGTH = 31

/** Characters a spreadsheet app may interpret as the start of a formula. */
const FORMULA_TRIGGER = /^[=+@\t\r]/
const NUMERIC = /^-?\d+(?:[.,]\d+)*(?:[eE][-+]?\d+)?%?$/
/**
 * Amounts, phone numbers and lone dashes: nothing in them can name a function,
 * a cell or a program. "+1-555-0100" and "+(1) - 5" are left out, because a
 * spreadsheet would work them out as sums.
 */
const SIGNED_NUMBER =
  /^[-+](?![\s(-]*[\d.,]+[\s%)]*-)[\d\s.,()\p{Sc}%-]*(?:°\s?[CF])?$/u
/** "@name" without brackets calls nothing. */
const HANDLE = /^@[\w.]+$/

/**
 * Neutralizes CSV formula injection for untrusted data (page text such as
 * `=HYPERLINK(...)` would otherwise run when the file is opened in Excel).
 * Signed numbers and @names are harmless and stay as they are.
 */
export function neutralizeFormula(value: string): string {
  if (SIGNED_NUMBER.test(value) || HANDLE.test(value)) return value
  if (FORMULA_TRIGGER.test(value)) return `'${value}`
  if (value.startsWith('-') && !NUMERIC.test(value)) return `'${value}`
  return value
}

function cellText(value: CellValue | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return `=${value.formula}`
  return String(value)
}

function quoteCsv(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/** Builds RFC 4180 CSV (CRLF line endings, quoted when needed). */
export function toCsv(
  header: string[] | undefined,
  rows: CellValue[][],
  options: { neutralizeFormulas?: boolean } = {},
): string {
  const encode = (value: CellValue | undefined) => {
    const text = cellText(value)
    return quoteCsv(options.neutralizeFormulas ? neutralizeFormula(text) : text)
  }
  const lines = [
    ...(header ? [header.map(encode).join(',')] : []),
    ...rows.map((row) => row.map(encode).join(',')),
  ]
  return lines.length ? `${lines.join('\r\n')}\r\n` : ''
}

/** Excel rejects sheet names over 31 chars or containing []:*?/\ and duplicates. */
export function sanitizeSheetNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((raw, index) => {
    let cleaned = raw
      .replace(/[[\]:*?/\\]/g, ' ')
      .replace(/^'+|'+$/g, '')
      .trim()
      .slice(0, MAX_SHEET_NAME_LENGTH)
      .replace(/^'+|'+$/g, '')
      .trim()
    if (!cleaned) cleaned = `Sheet${index + 1}`
    // Excel protects its own History sheet name.
    if (cleaned.toLowerCase() === 'history') cleaned = `${cleaned}_`
    let name = cleaned
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`
      name = `${cleaned.slice(0, MAX_SHEET_NAME_LENGTH - suffix.length)}${suffix}`
    }
    used.add(name.toLowerCase())
    return name
  })
}

/** Content-based column widths, bounded so one long cell cannot make a column unusable. */
export function autoColumnWidths(
  header: string[] | undefined,
  rows: CellValue[][],
): number[] {
  const columns = Math.max(
    header?.length ?? 0,
    ...rows.map((row) => row.length),
    0,
  )
  const widths: number[] = []
  for (let column = 0; column < columns; column++) {
    let longest = cellText(header?.[column]).length
    for (const row of rows.slice(0, AUTO_WIDTH_SAMPLE_ROWS)) {
      const longestLine = Math.max(
        ...cellText(row[column])
          .split('\n')
          .map((line) => line.length),
      )
      longest = Math.max(longest, longestLine)
    }
    widths.push(Math.min(MAX_AUTO_WIDTH, Math.max(MIN_AUTO_WIDTH, longest + 2)))
  }
  return widths
}

function toExcelValue(value: CellValue): ExcelJS.CellValue {
  if (value === null || typeof value !== 'object') return value
  return {
    formula: value.formula.replace(/^=/, ''),
  } as ExcelJS.CellFormulaValue
}

/** Builds an .xlsx workbook: bold header row, frozen header, sized columns. */
export async function buildXlsx(sheets: TabularSheet[]): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Roo'
  workbook.created = new Date()
  const names = sanitizeSheetNames(sheets.map((sheet) => sheet.name))

  sheets.forEach((sheet, index) => {
    const hasHeader = Boolean(sheet.header?.length)
    const freeze = hasHeader && (sheet.freezeHeader ?? true)
    const worksheet = workbook.addWorksheet(names[index], {
      views: freeze ? [{ state: 'frozen', ySplit: 1 }] : undefined,
    })
    const auto = autoColumnWidths(sheet.header, sheet.rows)
    auto.forEach((width, column) => {
      worksheet.getColumn(column + 1).width = sheet.widths?.[column] ?? width
    })
    if (hasHeader && sheet.header) {
      const headerRow = worksheet.addRow(sheet.header)
      headerRow.font = { bold: true }
    }
    for (const row of sheet.rows) {
      worksheet.addRow(row.map(toExcelValue))
    }
  })

  const buffer = await workbook.xlsx.writeBuffer()
  return new Uint8Array(buffer as ArrayBuffer)
}

/** A compact, fixed-width-free text preview of the first rows, for inline tool output. */
export function previewTable(
  header: string[] | undefined,
  rows: CellValue[][],
  maxRows: number,
  maxCellChars = 80,
): string {
  const clip = (value: CellValue | undefined) => {
    const text = cellText(value).replace(/\s+/g, ' ').trim()
    return text.length > maxCellChars
      ? `${text.slice(0, maxCellChars - 1)}…`
      : text
  }
  const lines: string[] = []
  if (header?.length) lines.push(`| ${header.map(clip).join(' | ')} |`)
  for (const row of rows.slice(0, maxRows)) {
    lines.push(`| ${row.map(clip).join(' | ')} |`)
  }
  if (rows.length > maxRows) {
    lines.push(`… ${rows.length - maxRows} more row(s)`)
  }
  return lines.join('\n')
}
