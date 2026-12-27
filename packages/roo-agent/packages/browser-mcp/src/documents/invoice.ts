/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Heuristic invoice field extraction over plain text.
 *
 * Works on whatever the document reader produced: a PDF text layer, OCR rows
 * (columns separated by tabs), DOCX paragraphs or XLSX rows as CSV. It is a
 * first pass for the model, not an authority: every field is optional, a
 * field that is not found stays absent (listed in `missing`), and the
 * arithmetic `checks` tell the model which numbers agree with each other so
 * it knows what to verify against the raw text.
 */

import { withLineBreaks } from './tables'

export interface InvoiceDate {
  /** The date as written. */
  raw: string
  /** YYYY-MM-DD when the written form is unambiguous. */
  iso?: string
}

export interface InvoiceLineItem {
  description: string
  quantity?: number
  unitPrice?: number
  amount?: number
}

export interface ParsedInvoice {
  vendor?: string
  invoiceNumber?: string
  issueDate?: InvoiceDate
  dueDate?: InvoiceDate
  currency?: { code?: string; symbol?: string }
  subtotal?: number
  tax?: number
  /** Percentage, e.g. 20 for "VAT 20%". */
  taxRate?: number
  total?: number
  lineItems: InvoiceLineItem[]
  checks: {
    lineItemsSumMatchesSubtotal?: boolean
    subtotalPlusTaxMatchesTotal?: boolean
  }
  missing: string[]
}

const CURRENCY_CODES = [
  'USD',
  'EUR',
  'GBP',
  'INR',
  'JPY',
  'CNY',
  'CAD',
  'AUD',
  'NZD',
  'CHF',
  'SEK',
  'NOK',
  'DKK',
  'PLN',
  'CZK',
  'HUF',
  'SGD',
  'HKD',
  'KRW',
  'BRL',
  'MXN',
  'ZAR',
  'AED',
  'SAR',
  'ILS',
  'TRY',
  'RUB',
  'THB',
  'IDR',
  'MYR',
  'PHP',
  'VND',
  'NGN',
  'KES',
  'EGP',
  'PKR',
  'BDT',
  'LKR',
  'TWD',
  'ARS',
  'CLP',
  'COP',
] as const

/** Symbols that name exactly one currency. "$", "¥" and "kr" are shared, so they map to no code. */
const UNAMBIGUOUS_SYMBOLS: Record<string, string> = {
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
  '₩': 'KRW',
  '₺': 'TRY',
  '₽': 'RUB',
  '₪': 'ILS',
  '₦': 'NGN',
  '₱': 'PHP',
  '฿': 'THB',
  US$: 'USD',
  C$: 'CAD',
  A$: 'AUD',
  NZ$: 'NZD',
  S$: 'SGD',
  HK$: 'HKD',
  R$: 'BRL',
}
const AMBIGUOUS_SYMBOLS = ['$', '¥']

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

/**
 * An amount as written: optional sign/parens, digits with , . or space
 * grouping, or Indian grouping (1,23,456.00). The latter may not follow a
 * comma, so the cells of a CSV row ("Total,2,10,500") stay apart.
 */
const AMOUNT_PATTERN =
  /\(?-?(?:[A-Z]{3}\s?|US\$|[A-Z]{1,2}\$|[$€£₹¥₩₺₽₪₦₱฿])?\s?-?(?:(?<![\d,])\d{1,2}(?:,\d{2})+,\d{3}(?!,?\d)|\d{1,3}(?:[,.\s '’]\d{3})*)(?:[.,]\d{1,2})?\)?(?!\d)|\(?-?(?:[A-Z]{3}\s?|[$€£₹¥])?\s?-?\d+(?:[.,]\d{1,2})?\)?(?!\d)/g

export function parseInvoiceText(text: string): ParsedInvoice {
  const lines = withLineBreaks(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/ /g, ' ').trimEnd())
  const nonEmpty = lines.filter((line) => line.trim())

  const invoice: ParsedInvoice = {
    lineItems: [],
    checks: {},
    missing: [],
  }

  invoice.invoiceNumber = findInvoiceNumber(nonEmpty)
  invoice.issueDate = findLabeledDate(nonEmpty, ISSUE_DATE_LABELS)
  invoice.dueDate = findLabeledDate(nonEmpty, DUE_DATE_LABELS)
  invoice.currency = findCurrency(text)
  invoice.vendor = findVendor(nonEmpty)

  const subtotal = findLabeledAmount(nonEmpty, SUBTOTAL_LABELS)
  const tax = findLabeledAmount(nonEmpty, TAX_LABELS)
  const total = chooseTotal(nonEmpty, subtotal, tax)
  invoice.subtotal = subtotal?.value
  invoice.tax = tax?.value
  invoice.taxRate = tax?.rate
  invoice.total = total?.value

  invoice.lineItems = findLineItems(lines)

  if (invoice.lineItems.length > 0 && invoice.subtotal !== undefined) {
    const sum = invoice.lineItems.reduce(
      (acc, item) => acc + (item.amount ?? 0),
      0,
    )
    invoice.checks.lineItemsSumMatchesSubtotal = nearlyEqual(
      sum,
      invoice.subtotal,
    )
  }
  if (
    invoice.subtotal !== undefined &&
    invoice.tax !== undefined &&
    invoice.total !== undefined
  ) {
    invoice.checks.subtotalPlusTaxMatchesTotal = nearlyEqual(
      invoice.subtotal + invoice.tax,
      invoice.total,
    )
  }

  for (const field of [
    'vendor',
    'invoiceNumber',
    'issueDate',
    'dueDate',
    'currency',
    'subtotal',
    'tax',
    'total',
  ] as const) {
    if (invoice[field] === undefined) invoice.missing.push(field)
  }
  if (invoice.lineItems.length === 0) invoice.missing.push('lineItems')
  return dropUndefined(invoice)
}

function dropUndefined(invoice: ParsedInvoice): ParsedInvoice {
  for (const key of Object.keys(invoice) as Array<keyof ParsedInvoice>) {
    if (invoice[key] === undefined) delete invoice[key]
  }
  return invoice
}

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(0.011, Math.abs(b) * 0.0005)
}

// ---------------------------------------------------------------- numbers

/**
 * Parses an amount as written in either convention: "1,234.56", "1.234,56",
 * "1 234,56", "(12.00)" (negative), "-12". The last separator followed by one
 * or two digits is the decimal point; every other separator is grouping.
 */
export function parseAmount(raw: string): number | undefined {
  const firstDigit = raw.search(/\d/)
  const negative =
    /^\s*\(.*\)\s*$/.test(raw) ||
    (firstDigit > 0 && raw.slice(0, firstDigit).includes('-'))
  const digits = raw.replace(/[^\d.,]/g, '')
  if (!/\d/.test(digits)) return undefined
  const decimalMatch = /[.,](\d{1,2})$/.exec(digits)
  let normalized: string
  if (decimalMatch) {
    const integerPart = digits.slice(0, decimalMatch.index).replace(/[.,]/g, '')
    normalized = `${integerPart}.${decimalMatch[1]}`
  } else {
    normalized = digits.replace(/[.,]/g, '')
  }
  const value = Number(normalized)
  if (!Number.isFinite(value)) return undefined
  return negative ? -value : value
}

/** Amount-looking tokens on a line, excluding dates, percentages and long identifiers. */
function amountsIn(line: string): number[] {
  const cleaned = line
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g, ' ')
    .replace(/\d+(?:[.,]\d+)?\s?%/g, ' ')
  const values: number[] = []
  for (const match of cleaned.matchAll(AMOUNT_PATTERN)) {
    const token = match[0].trim()
    if (!token || !/\d/.test(token)) continue
    // A token glued to letters (INV-0042, A4) is an identifier, not money.
    const before = cleaned[match.index - 1] ?? ' '
    const after = cleaned[match.index + match[0].length] ?? ' '
    if (/[A-Za-z#-]/.test(before) && !/^[A-Z]{3}/.test(token)) continue
    if (/[A-Za-z]/.test(after)) continue
    const value = parseAmount(token)
    if (value !== undefined) values.push(value)
  }
  return values
}

// ------------------------------------------------------------------ dates

const ISSUE_DATE_LABELS = [
  /\binvoice\s+date\b/i,
  /\bdate\s+of\s+(?:issue|invoice)\b/i,
  /\bissue(?:d)?\s*(?:date|on)?\b/i,
  /\bbill(?:ing)?\s+date\b/i,
  /(?<!\bdue\s)\bdate\b(?!\s*(?:due|paid))/i,
]
const DUE_DATE_LABELS = [
  /\bdue\s+date\b/i,
  /\bpayment\s+due\b/i,
  /\bdue\s+(?:on|by)\b/i,
  /\bpay\s+by\b/i,
  /\bdue\b/i,
]

function findLabeledDate(
  lines: readonly string[],
  labels: readonly RegExp[],
): InvoiceDate | undefined {
  for (const label of labels) {
    for (const [index, line] of lines.entries()) {
      const match = label.exec(line)
      if (!match) continue
      // Due-date labels must not be satisfied by an issue-date line and vice versa.
      if (
        labels === ISSUE_DATE_LABELS &&
        /\bdue\b/i.test(line.slice(0, match.index + match[0].length))
      ) {
        continue
      }
      const after = line.slice(match.index + match[0].length)
      const sameLine = findDate(after)
      if (sameLine) return sameLine
      const nextLine = lines[index + 1] ?? ''
      const headerCells = splitColumns(line)
      const valueCells = splitColumns(nextLine)
      if (headerCells.length >= 2 && valueCells.length === headerCells.length) {
        const column = headerCells.findIndex((cell) => label.test(cell))
        if (column !== -1) {
          const date = findDate(valueCells[column] ?? '')
          if (date) return date
        }
      }
      const headers = dateHeadersInLine(line)
      if (headers.length >= 2) {
        const column = headers.findIndex(
          (header) => match.index >= header.start && match.index < header.end,
        )
        const dates = findDates(nextLine)
        if (column !== -1 && dates.length >= headers.length) {
          return dates[column]?.date
        }
      }
      const next = findDate(nextLine)
      if (next) return next
    }
  }
  return undefined
}

interface DateHeader {
  start: number
  end: number
}

function dateHeadersInLine(line: string): DateHeader[] {
  const matches: DateHeader[] = []
  for (const label of [...ISSUE_DATE_LABELS, ...DUE_DATE_LABELS]) {
    const match = label.exec(line)
    if (match) {
      matches.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  return matches
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .filter(
      (header, index, sorted) =>
        index === 0 || header.start >= (sorted[index - 1]?.end ?? 0),
    )
}

const DATE_PATTERNS: Array<{
  pattern: RegExp
  toIso: (match: RegExpExecArray) => string | undefined
}> = [
  {
    // 2026-11-03, 2026/11/03
    pattern: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/,
    toIso: (m) => isoDate(Number(m[1]), Number(m[2]), Number(m[3])),
  },
  {
    // 3 November 2026, 03 Nov 2026, 3rd Nov, 2026
    pattern:
      /\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})\b/,
    toIso: (m) => {
      const month = monthNumber(m[2])
      return month ? isoDate(Number(m[3]), month, Number(m[1])) : undefined
    },
  },
  {
    // November 3, 2026
    pattern: /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/,
    toIso: (m) => {
      const month = monthNumber(m[1])
      return month ? isoDate(Number(m[3]), month, Number(m[2])) : undefined
    },
  },
  {
    // 03/11/2026 or 11/03/2026: only unambiguous when one part exceeds 12.
    pattern: /\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/,
    toIso: (m) => {
      const a = Number(m[1])
      const b = Number(m[2])
      const year = m[3]?.length === 2 ? 2000 + Number(m[3]) : Number(m[3])
      if (a > 12 && b <= 12) return isoDate(year, b, a)
      if (b > 12 && a <= 12) return isoDate(year, a, b)
      if (a === b) return isoDate(year, a, b)
      return undefined
    },
  },
]

function monthNumber(name: string | undefined): number | undefined {
  if (!name) return undefined
  return MONTHS[
    name
      .toLowerCase()
      .slice(
        0,
        name.length >= 4 && name.toLowerCase().startsWith('sept') ? 4 : 3,
      )
  ]
}

function isoDate(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  if (year < 1900 || year > 2200) return undefined
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCDate() !== day) return undefined
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function findDates(text: string): Array<{ index: number; date: InvoiceDate }> {
  const found: Array<{ index: number; date: InvoiceDate }> = []
  for (const { pattern, toIso } of DATE_PATTERNS) {
    const global = new RegExp(pattern.source, `${pattern.flags}g`)
    for (const match of text.matchAll(global)) {
      const iso = toIso(match as RegExpExecArray)
      // A month-name pattern that matched a non-month word is not a date.
      if (iso === undefined && /[A-Za-z]/.test(match[0])) continue
      found.push({
        index: match.index ?? 0,
        date: iso ? { raw: match[0], iso } : { raw: match[0] },
      })
    }
  }
  return found
    .sort((a, b) => a.index - b.index)
    .filter(
      (entry, index, sorted) =>
        index === 0 || entry.index > (sorted[index - 1]?.index ?? -1),
    )
}

function findDate(text: string): InvoiceDate | undefined {
  return findDates(text)[0]?.date
}

// ------------------------------------------------------- invoice number

function findInvoiceNumber(lines: readonly string[]): string | undefined {
  const labeled =
    /\b(?:invoice|inv|bill|receipt)\.?\s*(?:no\.?|number|num\.?|nr\.?|#|id)\s*[:#.,]?\s*([A-Z0-9][A-Z0-9\-/_.]*[A-Z0-9]|[A-Z0-9])/i
  const hashed = /\b(?:invoice|inv)\s*#\s*([A-Z0-9][A-Z0-9\-/_.]*)/i
  const invoiceLabel =
    /\b(?:invoice|inv|bill|receipt)\.?\s*(?:(?:no\.?|number|num\.?|nr\.?|id)\b|#)/i
  const invoiceCell =
    /^(?:invoice|inv|bill|receipt)\.?\s*(?:no\.?|number|num\.?|nr\.?|#|id)\s*:?$/i
  for (const [index, line] of lines.entries()) {
    const match = labeled.exec(line) ?? hashed.exec(line)
    if (match?.[1] && /\d/.test(match[1])) return match[1]
    // Label alone on its line or as a column heading, value on the next line
    // ("Invoice Number" / "INV-7", or a row of headings above a row of values).
    const labelMatch = invoiceLabel.exec(line)
    if (labelMatch && !/\d/.test(line)) {
      const headerCells = splitColumns(line)
      const nextCells = splitColumns(lines[index + 1] ?? '')
      let next: string | undefined
      if (headerCells.length >= 2 && nextCells.length === headerCells.length) {
        const column = headerCells.findIndex((cell) => invoiceCell.test(cell))
        if (column !== -1) next = nextCells[column]?.split(/\s+/)[0]
      }
      if (!line.slice(0, labelMatch.index).trim()) {
        next ??= lines[index + 1]?.trim().split(/\s+/)[0]
      }
      if (next && /\d/.test(next)) return next
    }
  }
  return undefined
}

// --------------------------------------------------------------- currency

function currencyContext(
  text: string,
  index: number,
  length: number,
): { before: string; after: string } {
  const lineStart = Math.max(
    text.lastIndexOf('\n', index - 1),
    text.lastIndexOf('\t', index - 1),
    text.lastIndexOf('|', index - 1),
  )
  const before = text.slice(lineStart + 1, index).slice(-40)
  const afterAll = text.slice(index + length)
  const breakMatch = /[\n\t|]/.exec(afterAll)
  const afterCell =
    breakMatch === null ? afterAll : afterAll.slice(0, breakMatch.index)
  return { before, after: afterCell.slice(0, 40) }
}

function codeNearAmount(before: string, after: string): boolean {
  const amountAfter =
    /^[ \u00a0]*[-+]?[ \u00a0]*(?:[$€£₹¥₩₺₽₪₦₱฿]|[A-Z]{1,2}\$)?[ \u00a0]*(\d[\d.,]*)(.*)$/.exec(
      after,
    )
  if (amountAfter) {
    const rest = amountAfter[2] ?? ''
    if (!/^[ \u00a0]+[A-Za-z]/.test(rest)) return true
  }
  return /\d[\d.,]*[ \u00a0]*$/.test(before)
}

function findCurrency(text: string): ParsedInvoice['currency'] {
  const counts = new Map<string, number>()
  for (const code of CURRENCY_CODES) {
    let count = 0
    for (const match of text.matchAll(new RegExp(`\\b${code}\\b`, 'g'))) {
      const index = match.index ?? 0
      const { before, after } = currencyContext(text, index, code.length)
      if (
        codeNearAmount(before, after) ||
        /\b(?:currency|total|amount|subtotal|due|balance|payable|price|net|gross|tax|vat|gst|in)\s*[:=(-]?\s*$/i.test(
          before,
        )
      ) {
        count++
      }
    }
    if (count > 0) counts.set(code, count)
  }
  if (counts.size > 0) {
    const [code] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? []
    const symbol = Object.entries(UNAMBIGUOUS_SYMBOLS).find(
      ([sym, mapped]) => mapped === code && text.includes(sym),
    )?.[0]
    return symbol ? { code, symbol } : { code }
  }
  for (const [symbol, code] of Object.entries(UNAMBIGUOUS_SYMBOLS).sort(
    (a, b) => b[0].length - a[0].length,
  )) {
    if (text.includes(symbol)) return { code, symbol }
  }
  for (const symbol of AMBIGUOUS_SYMBOLS) {
    if (text.includes(symbol)) return { symbol }
  }
  return undefined
}

// ------------------------------------------------------------------ vendor

const COMPANY_SUFFIX =
  /\b(?:inc|llc|ltd|limited|gmbh|ag|plc|corp|corporation|co|company|pvt|pty|s\.?a\.?|s\.?r\.?l|b\.?v|oy|ab|as|llp|lp|sas|sarl|kk)\.?(?:\s|,|$)/i
const NOT_VENDOR =
  /\b(?:invoice|tax invoice|bill to|billed to|ship to|sold to|customer|client|date|due|total|amount|page|description|qty|quantity|statement|receipt|phone|tel|email|e-mail|www\.|http|vat\s*(?:no|number|id)|gst|abn|iban|swift|account)\b/i

function findVendor(lines: readonly string[]): string | undefined {
  // An explicit label wins.
  for (const [index, line] of lines.entries()) {
    const match =
      /^\s*(?:from|seller|vendor|supplier|issued by|bill from|billed by|payee)\s*:?\s*(.*)$/i.exec(
        line,
      )
    if (!match) continue
    const value = (match[1]?.trim() || lines[index + 1]?.trim()) ?? ''
    if (value && !NOT_VENDOR.test(value)) return cleanVendor(value)
  }
  const head = lines.slice(0, 15)
  // Then a company-looking name near the top, before the "bill to" block.
  const billTo = head.findIndex((line) =>
    /\b(?:bill(?:ed)?\s+to|sold\s+to|ship\s+to|customer)\b/i.test(line),
  )
  const beforeBillTo = billTo === -1 ? head : head.slice(0, billTo)
  const company = beforeBillTo.find(
    (line) => COMPANY_SUFFIX.test(line) && !NOT_VENDOR.test(line),
  )
  if (company) return cleanVendor(company)
  // Finally the first line that reads like a name rather than a label or number.
  const first = beforeBillTo.find((line) => {
    const trimmed = line.trim()
    return (
      trimmed.length >= 2 &&
      trimmed.length <= 80 &&
      /[A-Za-z]{2}/.test(trimmed) &&
      !NOT_VENDOR.test(trimmed) &&
      !/^[\d\s.,:/#-]+$/.test(trimmed)
    )
  })
  return first ? cleanVendor(first) : undefined
}

function cleanVendor(value: string): string {
  return value.split(/\t|\s{3,}|\s+\|\s+/)[0]?.trim() ?? value.trim()
}

// ----------------------------------------------------------------- amounts

const SUBTOTAL_LABELS = [
  /\bsub[\s-]?total\b/i,
  /\bnet\s+(?:amount|total)\b/i,
  /\btotal\s+(?:before|excl(?:\.|uding)?|ex\.?)\s*(?:tax|vat|gst)\b/i,
]
const TAX_LABELS = [
  /\b(?:total\s+)?(?:vat|gst|hst|pst|sales\s+tax|tax|iva|mwst|tva)\b(?!\s*(?:id|no|number|reg|invoice))/i,
]
const STRONG_TOTAL_LABELS = [
  /\b(?:total|amount|balance)\s+due\b/i,
  /\bgrand\s+total\b/i,
  /\btotal\s+(?:amount|payable|incl(?:\.|uding)?\s*(?:tax|vat|gst))\b/i,
  /\bamount\s+payable\b/i,
]
const TOTAL_LABELS = [/(?<!sub[\s-]?)\btotal\b/i]
const PAYMENT_LINE =
  /\b(?:amount\s+paid|total\s+paid|paid|deposit|payments?\s+received|less\s+deposit)\b/i

/**
 * A "balance due" or "amount due" line is what is still to pay after a
 * payment or deposit. When the invoice also has a plain total that agrees with
 * subtotal + tax, or names a payment or deposit, that is the invoice total.
 */
function chooseTotal(
  lines: readonly string[],
  subtotal: { value: number; rate?: number } | undefined,
  tax: { value: number; rate?: number } | undefined,
): { value: number; rate?: number } | undefined {
  const strong = findLabeledAmount(lines, STRONG_TOTAL_LABELS)
  const plain = findLabeledAmount(lines, TOTAL_LABELS)
  if (!plain) return strong
  if (!strong) return plain
  const matchesSummary =
    subtotal !== undefined &&
    tax !== undefined &&
    nearlyEqual(subtotal.value + tax.value, plain.value)
  const hasPayment = lines.some((line) => PAYMENT_LINE.test(line))
  return matchesSummary || hasPayment ? plain : strong
}

function isTaxIdentifier(line: string, match: RegExpExecArray): boolean {
  const tail = line.slice(match.index + match[0].length).trim()
  if (!tail.startsWith(':') && !tail.startsWith('#')) return false
  const value = tail.slice(1).trim()
  if (/[$€£₹¥]|\.\d|,\d{1,2}(?:\s|$)/.test(value)) return false
  if (/^[A-Z]{2}\s*\d/i.test(value)) return true
  return (
    /^[\d\s-]+$/.test(value) &&
    /[\s-]/.test(value) &&
    value.replace(/\D/g, '').length >= 5
  )
}

function isTableHeader(line: string): boolean {
  const hits = (
    Object.keys(HEADER_COLUMNS) as Array<keyof InvoiceLineItem>
  ).filter((key) => HEADER_COLUMNS[key].test(line))
  return hits.includes('description') && hits.length >= 2
}

function findLabeledAmount(
  lines: readonly string[],
  labels: readonly RegExp[],
): { value: number; rate?: number } | undefined {
  // Totals sit at the bottom; scanning upward finds the summary block before
  // any same-named column header in the line-item table.
  for (const label of labels) {
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index] ?? ''
      if (isTableHeader(line)) continue
      const match = label.exec(line)
      if (!match) continue
      if (
        labels !== SUBTOTAL_LABELS &&
        SUBTOTAL_LABELS.some((sub) => sub.test(line))
      ) {
        continue
      }
      if (
        labels === TAX_LABELS &&
        (/\b(?:total|amount)\s+(?:due|payable)\b|\bincl/i.test(line) ||
          isTaxIdentifier(line, match))
      ) {
        continue
      }
      const after = line.slice(match.index + match[0].length)
      const amounts = amountsIn(after)
      const value = amounts.at(-1) ?? amountsIn(lines[index + 1] ?? '').at(-1)
      if (value === undefined) continue
      const rate = /(\d+(?:[.,]\d+)?)\s?%/.exec(line)?.[1]
      return rate ? { value, rate: Number(rate.replace(',', '.')) } : { value }
    }
  }
  return undefined
}

// -------------------------------------------------------------- line items

const HEADER_COLUMNS: Record<keyof InvoiceLineItem, RegExp> = {
  description:
    /\b(?:description|item|items|product|service|services|details|particulars|article)\b/i,
  quantity: /\b(?:qty|quantity|units?|hours|hrs|pcs)\b/i,
  unitPrice: /\b(?:unit\s*price|unit\s*cost|price|rate|unit)\b/i,
  amount: /\b(?:amount|line\s*total|total|subtotal|net)\b/i,
}
const STOP_ROW =
  /^\s*(?:sub[\s-]?totals?|totals?|tax(?:es)?|vat|gst|amount\s+due|balances?|grand\s+totals?|notes?|payments?|thank)\b/i

function splitColumns(line: string): string[] {
  const separator = line.includes('\t')
    ? /\t+/
    : line.includes('|')
      ? /\s*\|\s*/
      : /,(?=(?:[^"]*"[^"]*")*[^"]*$)/.test(line) && !/\s{2,}/.test(line)
        ? /,(?=(?:[^"]*"[^"]*")*[^"]*$)/
        : /\s{2,}/
  return line
    .split(separator)
    .map((cell) => cell.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

/**
 * Finds a table header naming at least a description and an amount-ish
 * column, then reads rows until the totals block. Without a header, falls
 * back to rows shaped "text  qty  price  amount" whose arithmetic agrees.
 */
function findLineItems(lines: readonly string[]): InvoiceLineItem[] {
  const headerIndex = lines.findIndex((line) => {
    const hits = (
      Object.keys(HEADER_COLUMNS) as Array<keyof InvoiceLineItem>
    ).filter((key) => HEADER_COLUMNS[key].test(line))
    return (
      hits.includes('description') && hits.length >= 2 && !STOP_ROW.test(line)
    )
  })

  const items: InvoiceLineItem[] = []
  if (headerIndex !== -1) {
    const header = splitColumns(lines[headerIndex] ?? '')
    const roles = header.map(columnRole)
    for (const line of lines.slice(headerIndex + 1)) {
      if (!line.trim()) {
        if (items.length > 0) break
        continue
      }
      const cells = splitColumns(line)
      if (STOP_ROW.test(line) && !isFullItemRow(cells, roles)) break
      const item = rowToItem(cells, roles)
      if (item) items.push(item)
    }
    if (items.length > 0) return items
  }

  for (const line of lines) {
    const cells = splitColumns(line)
    if (STOP_ROW.test(line) && !isFullItemRow(cells, [])) continue
    if (cells.length < 3) continue
    const item = rowToItem(cells, [])
    if (isCompleteItem(item)) {
      items.push(item)
    }
  }
  return items
}

function isFullItemRow(
  cells: readonly string[],
  roles: ReadonlyArray<keyof InvoiceLineItem | undefined>,
): boolean {
  return isCompleteItem(rowToItem(cells, roles))
}

function isCompleteItem(
  item: InvoiceLineItem | undefined,
): item is InvoiceLineItem {
  return (
    item?.quantity !== undefined &&
    item.unitPrice !== undefined &&
    item.amount !== undefined &&
    nearlyEqual(item.quantity * item.unitPrice, item.amount)
  )
}

function columnRole(cell: string): keyof InvoiceLineItem | undefined {
  // Order matters: "Unit price" is a price, not a quantity unit; "Line total" is an amount.
  if (/\bunit\s*(?:price|cost)\b|\bprice\b|\brate\b/i.test(cell))
    return 'unitPrice'
  if (HEADER_COLUMNS.quantity.test(cell)) return 'quantity'
  if (HEADER_COLUMNS.amount.test(cell)) return 'amount'
  if (HEADER_COLUMNS.description.test(cell)) return 'description'
  return undefined
}

/** A cell holding only an amount, optionally with a currency code or symbol. */
function isNumericCell(cell: string): boolean {
  return (
    /\d/.test(cell) &&
    /^\(?-?\s*(?:[A-Z]{3}\s?|US\$|[A-Z]{1,2}\$|[$€£₹¥])?\s*-?[\d.,\s'’]+\)?\s*(?:[A-Z]{3})?$/.test(
      cell.trim(),
    )
  )
}

/**
 * Positional fallback for rows without a usable header: text cells form the
 * description; numeric cells, read right to left, are amount, unit price,
 * quantity. With two numbers, a whole number that differs from the amount
 * reads as a quantity and anything else as a unit price. Nothing is derived.
 */
function positionalItem(cells: readonly string[]): InvoiceLineItem | undefined {
  const description = cells.filter((cell) => !isNumericCell(cell)).join(' ')
  const numbers = cells
    .filter(isNumericCell)
    .map(parseAmount)
    .filter((value): value is number => value !== undefined)
  const amount = numbers.at(-1)
  if (!description || amount === undefined) return undefined
  const item: InvoiceLineItem = { description, amount }
  if (numbers.length >= 3) {
    item.quantity = numbers.at(-3)
    item.unitPrice = numbers.at(-2)
  } else if (numbers.length === 2) {
    const first = numbers[0] as number
    if (Number.isInteger(first) && first !== amount) item.quantity = first
    else item.unitPrice = first
  }
  return item
}

function rowToItem(
  cells: readonly string[],
  roles: ReadonlyArray<keyof InvoiceLineItem | undefined>,
): InvoiceLineItem | undefined {
  if (cells.length < 2) return undefined
  const item: Partial<InvoiceLineItem> = {}
  if (roles.length === cells.length) {
    for (const [index, cell] of cells.entries()) {
      const role = roles[index]
      if (!role) continue
      if (role === 'description') {
        item.description = cell
      } else {
        const value = amountsIn(cell).at(-1)
        if (value !== undefined) item[role] = value
      }
    }
  }
  if (!item.description || item.amount === undefined) {
    const positional = positionalItem(cells)
    if (!positional) return undefined
    Object.assign(item, positional)
  }
  if (!item.description || !/[A-Za-z]/.test(item.description)) return undefined
  return item as InvoiceLineItem
}
