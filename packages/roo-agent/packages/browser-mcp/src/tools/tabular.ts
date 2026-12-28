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
  /** Turns plain number strings from a page into Excel numbers. */
  parseNumbers?: boolean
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
    ...(header?.length ? [header.map(encode).join(',')] : []),
    ...rows.map((row) => row.map(encode).join(',')),
  ]
  return lines.length ? `${lines.join('\r\n')}\r\n` : ''
}

/** UTF-8 bytes with a byte-order mark, which Excel needs to read accents right. */
export function encodeCsv(csv: string): Uint8Array {
  const body = new TextEncoder().encode(csv)
  const bytes = new Uint8Array(body.length + 3)
  bytes.set([0xef, 0xbb, 0xbf])
  bytes.set(body, 3)
  return bytes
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

/** Text about as wide as the cell; Excel shows #### for a date that is wider. */
function shownText(value: CellValue | undefined): string {
  if (typeof value === 'object' && value !== null) {
    return dateFormulaFormat(value.formula.replace(/^=/, '')) ?? cellText(value)
  }
  return cellText(value)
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
        ...shownText(row[column])
          .split('\n')
          .map((line) => line.length),
      )
      longest = Math.max(longest, longestLine)
    }
    widths.push(Math.min(MAX_AUTO_WIDTH, Math.max(MIN_AUTO_WIDTH, longest + 2)))
  }
  return widths
}

const FUTURE_FUNCTIONS: Record<string, string> = {
  aggregate: '_xlfn.AGGREGATE',
  'beta.dist': '_xlfn.BETA.DIST',
  'beta.inv': '_xlfn.BETA.INV',
  'binom.dist': '_xlfn.BINOM.DIST',
  'binom.dist.range': '_xlfn.BINOM.DIST.RANGE',
  'binom.inv': '_xlfn.BINOM.INV',
  'ceiling.math': '_xlfn.CEILING.MATH',
  'ceiling.precise': '_xlfn.CEILING.PRECISE',
  'chisq.dist': '_xlfn.CHISQ.DIST',
  'chisq.dist.rt': '_xlfn.CHISQ.DIST.RT',
  'chisq.inv': '_xlfn.CHISQ.INV',
  'chisq.inv.rt': '_xlfn.CHISQ.INV.RT',
  'chisq.test': '_xlfn.CHISQ.TEST',
  concat: '_xlfn.CONCAT',
  'confidence.norm': '_xlfn.CONFIDENCE.NORM',
  'confidence.t': '_xlfn.CONFIDENCE.T',
  'covariance.p': '_xlfn.COVARIANCE.P',
  'covariance.s': '_xlfn.COVARIANCE.S',
  'erf.precise': '_xlfn.ERF.PRECISE',
  'erfc.precise': '_xlfn.ERFC.PRECISE',
  'expon.dist': '_xlfn.EXPON.DIST',
  'f.dist': '_xlfn.F.DIST',
  'f.dist.rt': '_xlfn.F.DIST.RT',
  'f.inv': '_xlfn.F.INV',
  'f.inv.rt': '_xlfn.F.INV.RT',
  'f.test': '_xlfn.F.TEST',
  filterxml: '_xlfn.FILTERXML',
  'floor.math': '_xlfn.FLOOR.MATH',
  'floor.precise': '_xlfn.FLOOR.PRECISE',
  'forecast.ets': '_xlfn.FORECAST.ETS',
  'forecast.ets.confint': '_xlfn.FORECAST.ETS.CONFINT',
  'forecast.ets.seasonality': '_xlfn.FORECAST.ETS.SEASONALITY',
  'forecast.ets.stat': '_xlfn.FORECAST.ETS.STAT',
  'forecast.linear': '_xlfn.FORECAST.LINEAR',
  formulatext: '_xlfn.FORMULATEXT',
  gamma: '_xlfn.GAMMA',
  'gamma.dist': '_xlfn.GAMMA.DIST',
  'gamma.inv': '_xlfn.GAMMA.INV',
  'gammaln.precise': '_xlfn.GAMMALN.PRECISE',
  gauss: '_xlfn.GAUSS',
  'hypgeom.dist': '_xlfn.HYPGEOM.DIST',
  ifna: '_xlfn.IFNA',
  ifs: '_xlfn.IFS',
  isformula: '_xlfn.ISFORMULA',
  'iso.ceiling': '_xlfn.ISO.CEILING',
  lambda: '_xlfn.LAMBDA',
  let: '_xlfn.LET',
  'lognorm.dist': '_xlfn.LOGNORM.DIST',
  'lognorm.inv': '_xlfn.LOGNORM.INV',
  makearray: '_xlfn.MAKEARRAY',
  map: '_xlfn.MAP',
  maxifs: '_xlfn.MAXIFS',
  minifs: '_xlfn.MINIFS',
  'mode.mult': '_xlfn.MODE.MULT',
  'mode.sngl': '_xlfn.MODE.SNGL',
  'negbinom.dist': '_xlfn.NEGBINOM.DIST',
  'networkdays.intl': '_xlfn.NETWORKDAYS.INTL',
  'norm.dist': '_xlfn.NORM.DIST',
  'norm.inv': '_xlfn.NORM.INV',
  'norm.s.dist': '_xlfn.NORM.S.DIST',
  'norm.s.inv': '_xlfn.NORM.S.INV',
  numbervalue: '_xlfn.NUMBERVALUE',
  pduration: '_xlfn.PDURATION',
  'percentile.exc': '_xlfn.PERCENTILE.EXC',
  'percentile.inc': '_xlfn.PERCENTILE.INC',
  'percentrank.exc': '_xlfn.PERCENTRANK.EXC',
  'percentrank.inc': '_xlfn.PERCENTRANK.INC',
  permutationa: '_xlfn.PERMUTATIONA',
  phi: '_xlfn.PHI',
  'poisson.dist': '_xlfn.POISSON.DIST',
  'quartile.exc': '_xlfn.QUARTILE.EXC',
  'quartile.inc': '_xlfn.QUARTILE.INC',
  'rank.avg': '_xlfn.RANK.AVG',
  'rank.eq': '_xlfn.RANK.EQ',
  reduce: '_xlfn.REDUCE',
  rri: '_xlfn.RRI',
  scan: '_xlfn.SCAN',
  sheet: '_xlfn.SHEET',
  sheets: '_xlfn.SHEETS',
  'skew.p': '_xlfn.SKEW.P',
  'stdev.p': '_xlfn.STDEV.P',
  'stdev.s': '_xlfn.STDEV.S',
  switch: '_xlfn.SWITCH',
  't.dist': '_xlfn.T.DIST',
  't.dist.2t': '_xlfn.T.DIST.2T',
  't.dist.rt': '_xlfn.T.DIST.RT',
  't.inv': '_xlfn.T.INV',
  't.inv.2t': '_xlfn.T.INV.2T',
  't.test': '_xlfn.T.TEST',
  textjoin: '_xlfn.TEXTJOIN',
  unichar: '_xlfn.UNICHAR',
  unicode: '_xlfn.UNICODE',
  'var.p': '_xlfn.VAR.P',
  'var.s': '_xlfn.VAR.S',
  'weibull.dist': '_xlfn.WEIBULL.DIST',
  'workday.intl': '_xlfn.WORKDAY.INTL',
  xlookup: '_xlfn.XLOOKUP',
  xmatch: '_xlfn.XMATCH',
  xor: '_xlfn.XOR',
  'z.test': '_xlfn.Z.TEST',
  filter: '_xlfn._xlws.FILTER',
  randarray: '_xlfn._xlws.RANDARRAY',
  sequence: '_xlfn._xlws.SEQUENCE',
  sort: '_xlfn._xlws.SORT',
  sortby: '_xlfn._xlws.SORTBY',
  unique: '_xlfn._xlws.UNIQUE',
  bycol: '_xlfn.BYCOL',
  byrow: '_xlfn.BYROW',
  choosecols: '_xlfn.CHOOSECOLS',
  chooserows: '_xlfn.CHOOSEROWS',
  drop: '_xlfn.DROP',
  expand: '_xlfn.EXPAND',
  hstack: '_xlfn.HSTACK',
  image: '_xlfn.IMAGE',
  isomitted: '_xlfn.ISOMITTED',
  take: '_xlfn.TAKE',
  textafter: '_xlfn.TEXTAFTER',
  textbefore: '_xlfn.TEXTBEFORE',
  textsplit: '_xlfn.TEXTSPLIT',
  tocol: '_xlfn.TOCOL',
  torow: '_xlfn.TOROW',
  vstack: '_xlfn.VSTACK',
  wrapcols: '_xlfn.WRAPCOLS',
  wraprows: '_xlfn.WRAPROWS',
}

/** Adds the prefix Excel needs for functions newer than the original file format. */
function prefixFutureFunctions(formula: string): string {
  let result = ''
  let index = 0
  while (index < formula.length) {
    const char = formula[index] ?? ''
    if (char === '"' || char === "'") {
      result += char
      index++
      while (index < formula.length) {
        const current = formula[index] ?? ''
        result += current
        if (current === char) {
          if (formula[index + 1] === char) {
            result += formula[index + 1]
            index += 2
            continue
          }
          index++
          break
        }
        index++
      }
      continue
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1
      while (end < formula.length && /[A-Za-z0-9_.]/.test(formula[end] ?? '')) {
        end++
      }
      const identifier = formula.slice(index, end)
      const replacement =
        formula[end] === '('
          ? FUTURE_FUNCTIONS[identifier.toLowerCase()]
          : undefined
      result += replacement ?? identifier
      index = end
      continue
    }
    result += char
    index++
  }
  return result
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sheetReferenceRewriter(
  original: readonly string[],
  final: readonly string[],
): (formula: string) => string {
  const exactCounts = new Map<string, number>()
  const foldedCounts = new Map<string, number>()
  for (const name of original) {
    exactCounts.set(name, (exactCounts.get(name) ?? 0) + 1)
    const folded = name.toLowerCase()
    foldedCounts.set(folded, (foldedCounts.get(folded) ?? 0) + 1)
  }
  type Entry = { quoted: string; unquoted: string }
  const map = new Map<string, Entry>()
  original.forEach((name, index) => {
    const target = final[index]
    if (!target || target === name) return
    // Skip ambiguous case-variant duplicates (Excel names are case-insensitive).
    if ((foldedCounts.get(name.toLowerCase()) ?? 0) !== 1) return
    // For exact-string duplicates, only rewrite the first occurrence.
    if (
      (exactCounts.get(name) ?? 0) !== 1 &&
      original.indexOf(name) !== index
    ) {
      return
    }
    const quotedNew = `'${target.replace(/'/g, "''")}'`
    const unquotedNew = /^[A-Za-z_\\][A-Za-z0-9_.]*$/.test(target)
      ? target
      : quotedNew
    map.set(name.toLowerCase(), { quoted: quotedNew, unquoted: unquotedNew })
  })
  if (map.size === 0) return (formula) => formula

  const replaceUnquoted = (text: string) => {
    let out = text.replace(
      /(?<![A-Za-z0-9_.])([A-Za-z_\\][A-Za-z0-9_.]*)(?=[!:])/g,
      (m) => {
        const e = map.get(m.toLowerCase())
        return e ? e.unquoted : m
      },
    )
    // Also catch unquoted refs for names that contain chars invalid in unquoted
    // sheet names (e.g. a slash) so broken formulas still get repaired.
    for (const [key, e] of map) {
      if (/^[A-Za-z_\\][A-Za-z0-9_.]*$/.test(key)) continue
      const pattern = new RegExp(
        `(?<![A-Za-z0-9_.''])${escapeRegExp(key)}(?=[!:])`,
        'gi',
      )
      out = out.replace(pattern, e.unquoted)
    }
    return out
  }

  const replaceQuotedToken = (token: string): string => {
    // token is like 'Sheet' or 'Sheet1:Sheet2' (including outer quotes)
    const inner = token.slice(1, -1).replace(/''/g, "'")
    if (inner.includes(':')) {
      const parts = inner.split(':')
      if (parts.length === 2) {
        const [a, b] = parts
        const ea = map.get((a ?? '').toLowerCase())
        const eb = map.get((b ?? '').toLowerCase())
        if (ea || eb) {
          const qa = (
            ea ? ea.quoted : `'${(a ?? '').replace(/'/g, "''")}'`
          ).replace(/^'|'$/g, '')
          const qb = (
            eb ? eb.quoted : `'${(b ?? '').replace(/'/g, "''")}'`
          ).replace(/^'|'$/g, '')
          return `'${qa}:${qb}'`
        }
      }
      return token
    }
    const e = map.get(inner.toLowerCase())
    return e ? e.quoted : token
  }

  const replaceRefs = (text: string) => {
    // Replace quoted refs first: 'name'! or 'name:name'!
    let out = text.replace(/'(?:''|[^'])*'(?=!)/g, (m) => replaceQuotedToken(m))
    // Then unquoted refs/endpoints
    out = replaceUnquoted(out)
    return out
  }

  return (formula) => {
    let result = ''
    let index = 0
    while (index < formula.length) {
      if (formula[index] === '"') {
        const start = index
        index++
        while (index < formula.length) {
          if (formula[index] === '"') {
            if (formula[index + 1] === '"') {
              index += 2
              continue
            }
            index++
            break
          }
          index++
        }
        result += formula.slice(start, index)
        continue
      }
      const start = index
      while (index < formula.length && formula[index] !== '"') index++
      result += replaceRefs(formula.slice(start, index))
    }
    return result
  }
}

const ISO_DATE = 'yyyy-mm-dd'
const ISO_DATE_TIME = 'yyyy-mm-dd hh:mm'
const DATE_FUNCTIONS = new Set([
  'today',
  'date',
  'datevalue',
  'edate',
  'eomonth',
  'workday',
  'workday.intl',
])

/** A plain number written on a page, but not a code, phone number or amount. */
function plainExcelNumber(value: string): number | undefined {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return undefined
  const number = Number(value)
  if (!Number.isFinite(number) || Object.is(number, -0)) return undefined
  if (Number.isInteger(number) && !Number.isSafeInteger(number))
    return undefined
  return number
}

/** Excel's day count for a strict YYYY-MM-DD calendar date. */
function isoDateSerial(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1900 || month < 1 || month > 12 || day < 1) return undefined
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined
  }
  let serial = Math.round(date.getTime() / 86_400_000) + 25_569
  // Excel treats 1900 as a leap year, so earlier dates sit one lower.
  if (serial < 61) serial -= 1
  return serial
}

/** Splits at `separators` outside of quotes and brackets. */
function splitFormula(
  formula: string,
  separators: string,
): { parts: string[]; found: string[] } {
  const parts: string[] = []
  const found: string[] = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let index = 0; index < formula.length; index++) {
    const char = formula[index] ?? ''
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(' || char === '{') depth++
    else if (char === ')' || char === '}') depth--
    else if (depth === 0 && separators.includes(char)) {
      parts.push(formula.slice(start, index))
      found.push(char)
      start = index + 1
    }
  }
  parts.push(formula.slice(start))
  return { parts: parts.map((part) => part.trim()), found }
}

/**
 * How to show a formula whose result is surely a date. A date function inside
 * is not enough: YEAR(TODAY()) is a year and TODAY()-B2 a number of days.
 */
function dateFormulaFormat(formula: string): string | undefined {
  if (splitFormula(formula, '*/^&=<>%').found.length > 0) return undefined
  const { parts, found } = splitFormula(formula, '+-')
  if (parts.length > 1) {
    const formats = parts.map(dateFormulaFormat)
    const dates = formats.filter(Boolean)
    const isDate = parts.every((part, index) => {
      if (index > 0 && found[index - 1] === '-') return /^[\d.]+$/.test(part)
      return part !== ''
    })
    return dates.length === 1 && isDate ? dates[0] : undefined
  }
  const call = /^([a-z][a-z.]*)?\((.*)\)$/is.exec(formula.trim())
  if (!call) return undefined
  const name = call[1]?.toLowerCase()
  const inside = call[2] ?? ''
  if (name === undefined) return dateFormulaFormat(inside)
  if (name === 'now') return ISO_DATE_TIME
  if (DATE_FUNCTIONS.has(name)) return ISO_DATE
  const values = splitFormula(inside, ',').parts
  if (name === 'if') values.shift()
  else if (!['iferror', 'min', 'max'].includes(name)) return undefined
  const formats = values
    .filter((value) => !/^"[^"]*"$/.test(value))
    .map(dateFormulaFormat)
  return formats.every(Boolean) ? formats[0] : undefined
}

/** How many digits Excel keeps of a number. */
const EXCEL_DIGITS = 15
/** Whole numbers from here on are mostly phone numbers and IDs. */
const LONG_NUMBER_DIGITS = 10

/**
 * Whether a column holds codes: a leading zero or more digits than Excel
 * keeps, or long whole numbers with no amount among them. All of its cells
 * stay text then, so that it sorts and compares as one column.
 */
function isCodeColumn(rows: CellValue[][], column: number): boolean {
  let long = false
  let amount = false
  for (const row of rows) {
    const value = row[column]
    if (typeof value !== 'string') continue
    if (/^0\d+$/.test(value)) return true
    if (plainExcelNumber(value) === undefined) continue
    const digits = value.replace(/\D/g, '').length
    if (digits > EXCEL_DIGITS) return true
    if (/[.-]/.test(value)) amount = true
    else if (digits >= LONG_NUMBER_DIGITS) long = true
  }
  return long && !amount
}

function toExcelCell(
  value: CellValue,
  rewriteFormula: (formula: string) => string = (formula) => formula,
  parseNumbers = false,
): { value: ExcelJS.CellValue; numFmt?: string } {
  if (typeof value === 'string') {
    const serial = isoDateSerial(value)
    if (serial !== undefined) return { value: serial, numFmt: ISO_DATE }
    if (parseNumbers) {
      const number = plainExcelNumber(value)
      if (number !== undefined) {
        // "24.50" keeps its last zero on screen.
        const decimals = value.split('.')[1]?.length ?? 0
        return {
          value: number,
          ...(String(number) !== value && {
            numFmt: `0.${'0'.repeat(decimals)}`,
          }),
        }
      }
    }
    return { value }
  }
  if (value === null || typeof value !== 'object') return { value }
  const formula = rewriteFormula(value.formula.replace(/^=/, ''))
  const numFmt = dateFormulaFormat(formula)
  return {
    value: {
      formula: prefixFutureFunctions(formula),
    } as ExcelJS.CellFormulaValue,
    ...(numFmt && { numFmt }),
  }
}

/** Builds an .xlsx workbook: bold header row, frozen header, sized columns. */
export async function buildXlsx(sheets: TabularSheet[]): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Roo'
  workbook.created = new Date()
  const originalNames = sheets.map((sheet) => sheet.name)
  const names = sanitizeSheetNames(originalNames)
  const rewrite = sheetReferenceRewriter(originalNames, names)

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
      sheet.header.forEach((value, column) => {
        if (typeof value === 'string' && value.includes('\n')) {
          headerRow.getCell(column + 1).alignment = {
            vertical: 'top',
            wrapText: true,
          }
        }
      })
    }
    const numeric = auto.map(
      (_, column) =>
        sheet.parseNumbers === true && !isCodeColumn(sheet.rows, column),
    )
    for (const row of sheet.rows) {
      const cells = row.map((value, column) =>
        toExcelCell(value, rewrite, numeric[column]),
      )
      const added = worksheet.addRow(cells.map((cell) => cell.value))
      row.forEach((value, column) => {
        const cell = added.getCell(column + 1)
        const format = cells[column]?.numFmt
        if (format) cell.numFmt = format
        if (typeof value === 'string' && value.includes('\n')) {
          cell.alignment = {
            ...cell.alignment,
            vertical: 'top',
            wrapText: true,
          }
        }
      })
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
