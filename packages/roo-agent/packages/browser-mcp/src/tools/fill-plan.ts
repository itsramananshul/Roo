/**
 * The deterministic core of `fill_from_document`: facts in, fill plan out.
 *
 *   document / text / JSON / table row
 *        │  factsFrom*()            (labelled key → value, with confidence)
 *        ▼
 *   facts ──deriveFacts()──► facts + derived (full name ⇄ parts, address parts, DOB parts)
 *        │
 *   form fields (fill-form-page.ts reads them in the page)
 *        │  fieldConcept()          (autocomplete > input type > label > name/id > placeholder)
 *        ▼
 *   buildFillPlan()  → one entry per field: action, value, confidence, reason
 *
 * No browser, no clock, no randomness: the same facts and the same form give
 * the same plan, so a dry run and the later `apply` agree.
 */

import { parseAmount, parseInvoiceText } from '../documents/invoice'
import { CELL_BREAK } from '../documents/tables'
import {
  factSide,
  factsForSide,
  fieldSide,
  type Side,
} from './fill-address-sides'
import { sameChoice, showsChoice } from './fill-choices'
import {
  type Concept,
  conceptFromAutocomplete,
  conceptFromText,
  isPhonePart,
  isSensitiveAutocomplete,
  isSensitiveLabel,
  mentionsPhone,
  normalizeLabel,
  parseBoolean,
} from './fill-concepts'
import { lineParts } from './fill-line-parts'
import { isFullName } from './fill-names'
import { mayGoOn } from './fill-number-signs'
import { type NumberStyle, numberStyleOf } from './fill-numbers'
import { askedConcept } from './fill-questions'
import {
  isWritersEmail,
  isWritersName,
  type Writer,
  writerIn,
} from './fill-row-owners'
import {
  type About,
  aboutOf,
  type FieldAbout,
  fieldsAbout,
  isCompany,
  isNameLike,
  sameSubject,
} from './fill-subjects'
import {
  isEmptyField,
  isOffice,
  type RowFact,
  type TableFacts,
  tableFacts,
} from './fill-tables'
import {
  isSomebodyElses,
  KEY_VALUE_LINE,
  leadingName,
  otherPeopleParts,
} from './fill-text-people'
import { hasUnclearAmounts, hasUnclearAmountsInText } from './fill-thousands'
import {
  adaptTextValue,
  type ChoiceOption,
  type DateOrder,
  dateFormatHint,
  type FieldShape,
  matchOption,
  parseAddress,
  parseDate,
} from './fill-values'

export interface Fact {
  /** The label as the source wrote it ("Postcode", "address.city"). */
  key: string
  value: string
  /** 0..1: how sure we are the value belongs to the key. */
  confidence: number
  /** About somebody no rule knows: only for a field with the very same label. */
  sameLabel?: true
  /** Where it came from: "data", "text", "row", "derived from name", ... */
  origin: string
  /** A JSON number: "." can only be its decimal point. */
  plainNumber?: true
  /** How the source wrote a number that `value` holds as a plain one. */
  written?: string
  /** The next line of the text, when a number may go on there. */
  next?: string
  /** Its text has amounts that may have three decimals: "€12.500". */
  unclearAmounts?: true
}

export interface FormOption extends ChoiceOption {
  selected?: boolean
}

/** One logical form field as read from the page (radios are grouped). */
export interface FormField extends FieldShape {
  /** Stable within one read: "f1", "f2", ... in document order. */
  id: string
  name: string
  htmlId: string
  autocomplete: string
  required: boolean
  visible: boolean
  disabled: boolean
  readOnly: boolean
  /** Current value; checkboxes report "true"/"false", radios the checked option value. */
  value: string
  /** Full length of the value when `value` holds only its start. */
  valueLength?: number
  options?: FormOption[]
  /** "password" | "card" | "file" | "captcha": a field that must never be filled. */
  sensitive?: string
  /** Fieldset legend or group label around the field. */
  section: string
  /** "main" or the iframe it lives in. */
  frame: string
  /** Checkbox groups: shared `name` label when several boxes form a set. */
  group?: string
}

export type PlanAction = 'fill' | 'select' | 'check' | 'uncheck' | 'skip'

export interface PlanEntry {
  field: string
  label: string
  kind: FormField['kind']
  required: boolean
  action: PlanAction
  /** Value to write (the option value for select/radio). */
  value?: string
  /** Option values for a multiple select. */
  values?: string[]
  /** Human-readable value (the option label for select/radio). */
  display?: string
  concept?: Concept
  /** Fact key the value came from. */
  source?: string
  confidence: number
  reason?: string
  current: string
}

const round = (value: number) => Math.round(value * 100) / 100
const DERIVED = 'derived from '
const INVOICE_ORIGIN = 'invoice parser'

// ---------------------------------------------------------------------------
// Facts

/** Flattens agent/JSON data into labelled facts ("address.city" -> "address city"). */
export function factsFromData(
  data: unknown,
  origin = 'data',
  prefix = '',
): Fact[] {
  const facts: Fact[] = []
  if (data === null || data === undefined) return facts
  if (Array.isArray(data)) {
    if (data.every((item) => typeof item !== 'object' || item === null)) {
      if (prefix) {
        facts.push({
          key: prefix,
          value: data.map(String).join(', '),
          confidence: 1,
          origin,
        })
      }
      return facts
    }
    data.forEach((item, index) => {
      facts.push(
        ...factsFromData(item, origin, `${prefix} ${index + 1}`.trim()),
      )
    })
    return facts
  }
  if (typeof data === 'object') {
    for (const [key, value] of Object.entries(
      data as Record<string, unknown>,
    )) {
      facts.push(
        ...factsFromData(value, origin, prefix ? `${prefix}.${key}` : key),
      )
    }
    return facts
  }
  const value = String(data).trim()
  if (prefix && value) {
    facts.push({
      key: prefix,
      value,
      confidence: 1,
      origin,
      ...(typeof data === 'number' && { plainNumber: true as const }),
    })
  }
  return facts
}

/** RFC 4180 CSV rows (quoted fields, doubled quotes, CRLF or LF). */
function splitCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"'
        index += 1
      } else if (char === '"') {
        quoted = false
      } else {
        cell += char
      }
      continue
    }
    if (char === '"' && cell === '') quoted = true
    else if (char === delimiter) {
      row.push(cell)
      cell = ''
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += char
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((cells) => cells.some((value) => value.trim() !== ''))
}

/**
 * The rows of a CSV table. Excel separates cells with semicolons where the
 * comma is the decimal sign, and .tsv files with tabs: the sign that cuts
 * every row like the header wins, then the one that gives more columns.
 */
export function parseCsv(text: string): string[][] {
  let best: { rows: string[][]; score: number } | undefined
  for (const delimiter of [',', ';', '\t']) {
    if (delimiter !== ',' && !text.includes(delimiter)) continue
    const rows = splitCsv(text, delimiter)
    const columns = rows[0]?.length ?? 0
    const even = rows.every((cells) => cells.length === columns)
    const score = columns < 2 ? 0 : columns + (even ? 1e6 : 0)
    if (!best || score > best.score) best = { rows, score }
  }
  return best?.rows ?? []
}

/**
 * One data row (1-based, after the header) of a CSV table as facts. Cells that
 * show one of `formulas` instead of its result say nothing.
 */
export function factsFromCsvRow(
  text: string,
  row: number,
  formulas?: ReadonlySet<string>,
): Fact[] {
  const rows = parseCsv(text)
  const header = rows[0]
  const values = rows[row]
  if (!header || !values) {
    throw new Error(
      `row ${row} does not exist (the table has ${Math.max(0, rows.length - 1)} data row(s)).`,
    )
  }
  return header.flatMap((label, index) => {
    const key = label.trim()
    const value = (values[index] ?? '').trim()
    if (!key || !value || formulas?.has(key) || formulas?.has(value)) return []
    return [{ key, value, confidence: 1, origin: `row ${row}` }]
  })
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const PHONE = /(?:\+|\b)\d[\d\s().-]{6,}\d\b/g
const URL_PATTERN = /\bhttps?:\/\/[^\s<>()]+|\b(?:www\.)[^\s<>()]+/gi
const BLOCK_HEADING =
  /^\s*(bill(?:ed)?\s+to|ship(?:ped)?\s+to|sold\s+to|address|mailing address|home address|customer)\s*:?\s*$/i

type AddFact = (
  key: string,
  value: string,
  confidence: number,
  origin?: string,
  more?: Pick<Fact, 'written' | 'next' | 'sameLabel'>,
) => void

const PAGE_LINE = /^(?:page|seite) \d+(?: ?(?:\/|of|von) ?\d+)?$/i

/** The next line with text, if the number at the end of `value` may go on there. */
function continuation(
  lines: readonly string[],
  from: number,
  value: string,
): string | undefined {
  let at = from + 1
  while (at < lines.length && (!lines[at] || PAGE_LINE.test(lines[at]))) at += 1
  const next = lines[at]?.slice(0, 60)
  return next && mayGoOn(value, next) ? next : undefined
}

const ADDRESS_HEADING =
  /^(?:[A-Za-z]+\s+){0,2}(?:experience|education|employment|work history|employment history|skills|languages|projects|interests|hobbies|profile|summary|publications|awards|certificates?|certifications?|training|references?|referees?|volunteer|achievements?|about me|personal)\b/i
const DATE_RANGE =
  /\b(?:19|20)\d{2}\s*(?:[-–—]|to|until|bis)\s*(?:19|20)\d{2}\b/i

function stopsAddress(text: string): boolean {
  if (ADDRESS_HEADING.test(text) || DATE_RANGE.test(text)) return true
  if (/[.!?]$/.test(text)) return true
  const words = text.split(/\s+/).filter(Boolean)
  return (
    words.length >= 6 &&
    !/,/.test(text) &&
    !/^\d/.test(text) &&
    !/\d{3,}/.test(text)
  )
}

function addressComplete(text: string): boolean {
  if (!text) return false
  const parsed = parseAddress(text)
  return Boolean(parsed.postalCode || parsed.country)
}

/** Unlabelled lines after `from`, up to the next blank, labelled or non-address line. */
function followingLines(
  lines: readonly string[],
  from: number,
  max: number,
  initial = '',
): string[] {
  const block: string[] = []
  for (let next = from + 1; next < lines.length && block.length < max; next++) {
    const candidate = lines[next]
    if (!candidate || KEY_VALUE_LINE.test(candidate)) break
    if (addressComplete([initial, ...block].filter(Boolean).join(', '))) break
    if (stopsAddress(candidate)) break
    block.push(candidate)
  }
  return block
}

/** "Bill to:" / "Address:" headings followed by an unlabelled block. */
function blockFacts(
  heading: string,
  block: readonly string[],
  add: AddFact,
): void {
  if (block.length === 0) return
  const origin = `"${heading}" block`
  if (/bill|sold|customer/i.test(heading)) {
    add('name', block[0], 0.75, origin)
    if (block.length > 1)
      add('address', block.slice(1).join(', '), 0.75, origin)
  } else {
    add('address', block.join(', '), 0.8, origin)
  }
}

/** The labels and values of a table row, or of any other line. */
const labelsIn = (
  { rows }: TableFacts,
  index: number,
  line: string,
): readonly RowFact[] => rows.get(index) ?? lineParts(line)

/** Labelled lines ("Postcode: NW1 6XE"), table rows and heading blocks. */
function labelledFacts(
  lines: readonly string[],
  tables: TableFacts,
  parts: ReadonlyArray<string | undefined>,
  addFact: AddFact,
  /** Whether amounts count that may be only a part of the total. */
  anyAmount: boolean,
): void {
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const part = parts[index]
    // "Phone: ..." under "Emergency contact" is that person's phone.
    const add: AddFact = (key, value, confidence, origin, extra) =>
      addFact(
        part && aboutOf(key).people.length === 0 ? `${part} ${key}` : key,
        value,
        confidence,
        origin,
        extra,
      )
    const heading = BLOCK_HEADING.exec(line)
    if (heading) {
      blockFacts(heading[1], followingLines(lines, index, 5), add)
      continue
    }
    for (const fact of labelsIn(tables, index, line)) {
      if (fact.unread || (fact.perhaps && !anyAmount)) continue
      const { key, value, last, sameLabel } = fact
      // "Address:" followed by more unlabelled lines is one address.
      const more =
        last && conceptFromText(key)?.concept === 'street-address'
          ? followingLines(lines, index, 4, value)
          : []
      const next = last ? continuation(lines, index, value) : undefined
      add(key, [value, ...more].join(', '), 0.9, undefined, {
        next,
        sameLabel,
      })
    }
  }
}

/**
 * A match inside one cell of a table row. Phone numbers in two cells next to
 * each other are two numbers; only a cell that says so itself ("Tel 555 ...")
 * tells which one counts.
 */
function inOneCell(
  line: string,
  start: number,
  text: string,
  pattern: RegExp,
): string | undefined {
  const cells = text.split(/[\t\v]/).map((cell) => cell.trim())
  // "+44 | 20 7946 0958" is one number.
  if (
    cells.length === 1 ||
    (cells.length === 2 && /^\+\d{1,3}$/.test(cells[0]))
  )
    return text
  const isWhole = (cell: string) => cell.match(pattern)?.[0] === cell
  const labelled = /[^\t\v]*$/.exec(line.slice(0, start))?.[0].trim()
  return isWhole(cells[0]) && (labelled || !cells.slice(1).some(isWhole))
    ? cells[0]
    : undefined
}

/** "Bob Smith, 555 ..., bob@example.com" in the form of Ada Lovelace. */
function startsWithAnother(line: string, writer: Writer): boolean {
  if (line.length > 200) return false
  const [name, detail = ''] = line.split(/\s*[,;|\t\v•·]\s*|\s[-–—]\s/)
  return (
    isFullName(name) &&
    (detail.includes('@') || /^\+?[\d\s().-]{7,}$/.test(detail)) &&
    !isWritersName(name, writer) &&
    !line.split(/[\s,;|]+/).some((word) => isWritersEmail(word, writer))
  )
}

/**
 * The lines of a form that speak for the office it goes to, up to an empty
 * one, or for somebody else.
 */
function othersLines(
  lines: readonly string[],
  tables: TableFacts,
  writer: Writer,
): ReadonlySet<number> {
  let isOffices = false
  return new Set(
    lines.flatMap((line, index) => {
      isOffices =
        line !== '' &&
        (isOffices || isOffice(line) || startsWithAnother(line, writer))
      return isOffices && !tables.rows.has(index) ? [index] : []
    }),
  )
}

/** The writer's name, when a label asks for it. */
function labelledWriter(
  lines: readonly string[],
  parts: ReadonlyArray<string | undefined>,
): Writer | undefined {
  const tables = tableFacts(lines, undefined, true)
  const own = lines.flatMap((line, index) =>
    parts[index] === undefined
      ? labelsIn(tables, index, line).filter((fact) => !fact.other)
      : [],
  )
  const writer = writerIn({
    labels: own.map(({ key }) => key),
    values: own.map(({ value }) => value),
  })
  return writer.given || writer.family ? writer : undefined
}

/**
 * Contact details recognised by shape, and a CV's leading name line. Those
 * of somebody else ("Referee email: ...") are left out.
 */
function patternFacts(
  lines: readonly string[],
  tables: TableFacts,
  parts: ReadonlyArray<string | undefined>,
  /** Known in a form, which asks for the name with a label. */
  writer: Writer | undefined,
  add: AddFact,
): void {
  const first = lines.findIndex(Boolean)
  const others = writer ? othersLines(lines, tables, writer) : new Set<number>()
  function* own(pattern: RegExp, only?: RegExp): Generator<string> {
    for (const [index, line] of lines.entries()) {
      if (parts[index] !== undefined || others.has(index)) continue
      if (only && !only.test(line)) continue
      const theirs = tables.rows.get(index)?.filter((fact) => fact.other)
      for (const { index: start, 0: match } of line.matchAll(pattern)) {
        const text = inOneCell(line, start, match, pattern)
        // Behind two numbers without a label nothing says whose the next is.
        if (!text) break
        if (theirs?.some((fact) => fact.value.includes(text))) continue
        const end = start + text.length
        if (!isSomebodyElses(line, start, end, index === first)) yield text
      }
    }
  }
  const [email] = own(EMAIL)
  if (email) add('email', email, 0.85, 'text (email pattern)')
  const [phone] = own(PHONE, /\b(?:phone|tel|mobile|cell)\b/i)
  if (phone) add('phone', phone, 0.85, 'text (phone pattern)')
  for (const url of own(URL_PATTERN)) {
    const clean = url.replace(/[.,;]+$/, '')
    const kind = /linkedin\.com/i.test(clean)
      ? 'linkedin'
      : /github\.com/i.test(clean)
        ? 'github'
        : 'website'
    add(kind, clean, kind === 'website' ? 0.6 : 0.85, 'text (URL)')
  }
  const name = leadingName(
    lines.map((line, index) => {
      if (index === first && tables.name) return tables.name
      return parts[index] === undefined ? line : undefined
    }),
  )
  if (
    name &&
    !/\b(invoice|resume|curriculum|cv|receipt|statement|quote)\b/i.test(name)
  ) {
    add('name', name, 0.8, 'text (first line)')
  }
}

/** At most five spaces between thousands, or a long row of numbers takes ages. */
const DECIMAL_AMOUNT =
  /(?<![\w.,-])\d[\d.,'’]*(?:\s(?=\d{3}(?!\d))[\d.,'’]*){0,5}[.,]\d{1,2}(?![\w-])/g

/** How an amount with decimals is written in a text, if only in one way. */
function writtenAmount(text: string, amount: number): string | undefined {
  const found = new Set(
    (text.match(DECIMAL_AMOUNT) ?? []).filter(
      (token) => parseAmount(token) === amount,
    ),
  )
  return found.size === 1 ? [...found][0] : undefined
}

/** Invoice fields through the same parser as document_parse_invoice. */
function invoiceFacts(text: string, add: AddFact): void {
  if (!/\binvoice\b/i.test(text)) return
  const invoice = parseInvoiceText(text)
  const origin = INVOICE_ORIGIN
  const date = (value: { iso?: string; raw: string } | undefined) =>
    value ? (value.iso ?? value.raw) : ''
  add('invoice number', invoice.invoiceNumber ?? '', 0.85, origin)
  add('invoice date', date(invoice.issueDate), 0.85, origin)
  add('due date', date(invoice.dueDate), 0.85, origin)
  const { total } = invoice
  if (total !== undefined)
    add('total', String(total), 0.85, origin, {
      written: writtenAmount(text, total),
    })
  add('currency', invoice.currency?.code ?? '', 0.85, origin)
  add('vendor', invoice.vendor ?? '', 0.7, origin)
}

/** Whether a text says what its total is, apart from amounts in columns. */
const statesTotal = (text: string, facts: readonly Fact[]) =>
  facts.some((fact) => isOwn(fact) && factConcept(fact.key) === 'amount') ||
  (/\binvoice\b/i.test(text) && parseInvoiceText(text).total !== undefined)

/**
 * Facts from free text (a CV, an invoice, an email, OCR output). Labelled
 * lines ("Postcode: NW1 6XE") are the strongest signal; contact details are
 * recognised by shape; a CV's leading name line and an invoice's
 * "Bill to" block are read with lower confidence. The first fact for a label
 * wins, so explicit labels beat the pattern guesses that follow.
 */
export function factsFromText(text: string): Fact[] {
  const facts: Fact[] = []
  const seen = new Map<string, Array<Side | undefined>>()
  const rawLines = text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    // "\v" is a line break too, but one that "." matches.
    .replaceAll(CELL_BREAK, '\v')
    .split('\n')
  const lines = rawLines.map((line) => line.trim())
  const add: AddFact = (key, value, confidence, origin = 'text', more) => {
    const clean = value.trim()
    if (!clean) return
    const label = normalizeLabel(key)
    const side = factSide({ key, origin })
    const sides = seen.get(label) ?? []
    // "Bill to" and "Ship to" are two addresses.
    if (sides.some((other) => !side || !other || side === other)) return
    seen.set(label, [...sides, side])
    facts.push({
      key,
      value: clean,
      confidence,
      origin,
      ...(more?.written && { written: more.written }),
      ...(more?.next && { next: more.next }),
      ...(more?.sameLabel && { sameLabel: true as const }),
    })
  }
  const parts = otherPeopleParts(lines, (at) => isEmptyField(rawLines, at))
  const writer = labelledWriter(rawLines, parts)
  const tables = tableFacts(rawLines, writer)
  labelledFacts(lines, tables, parts, add, false)
  patternFacts(lines, tables, parts, writer, add)
  if (!statesTotal(text, facts)) labelledFacts(lines, tables, parts, add, true)
  invoiceFacts(text, add)
  // The lines of a table are no facts, but show what its total may mean.
  return hasUnclearAmountsInText(lines)
    ? facts.map((fact) => ({ ...fact, unclearAmounts: true as const }))
    : facts
}

/** Concept of a fact: its leaf key first ("address.city" -> city), then the whole path. */
export function factConcept(key: string): Concept | undefined {
  const auto = conceptFromAutocomplete(key)
  if (auto && /^[a-z0-9-]+$/.test(key.trim())) return auto
  // "Years at current address: 5" is no address.
  if (askedConcept(key) === 'other') return undefined
  const leaf = conceptFromText(key.split('.').pop() ?? key)?.concept
  const whole = conceptFromText(key.replace(/\./g, ' '))?.concept
  // "company.name" is the company's name.
  if (leaf === 'name' && whole === 'organization') return whole
  return leaf ?? whole
}

/** Whether a fact is about the person filling the form. */
function isOwn(fact: Fact): boolean {
  if (fact.sameLabel) return false
  const about = aboutOf(fact.key, true)
  return about.people.length + about.things.length === 0
}

interface ConceptFact extends Fact {
  concept: Concept
}

/**
 * Adds facts implied by others without overriding any stated fact: full name
 * from parts and parts from a full name, address parts from one address
 * string, and date-of-birth day/month/year.
 */
/** Surname particles that belong to the family name ("van Gogh", "de la Cruz"). */
const NAME_PARTICLES = new Set([
  'van',
  'von',
  'der',
  'den',
  'de',
  'del',
  'della',
  'di',
  'da',
  'du',
  'la',
  'le',
  'dos',
  'das',
  'ter',
  'ten',
  'bin',
  'ibn',
  'al',
])

const NAME_TITLE = /^(?:mr|mrs|ms|miss|mx|dr|prof|professor|herr|frau)\.?$/i
/** "Jr.", "III" and "Ph.D." behind a name, compared without their dots. */
const NAME_SUFFIX =
  /^(?:[Jj][Rr]|[Ss][Rr]|II|III|IV|[Pp][Hh][Dd]|[Ee][Ss][Qq]|MBA|DDS|CPA|MSc|BSc)$/
/** Also initials, or short for a first name: only behind a name of two words. */
const PERHAPS_SUFFIX = /^(?:MD|JD|DO|RN|MA|BA|MS|BS)$/

/**
 * The words between the commas of a name, without titles and suffixes:
 * "Dr. Jane Doe, PhD" -> [["Jane", "Doe"]].
 */
function nameParts(full: string): { parts: string[][]; titled: boolean } {
  let titled = false
  const parts: string[][] = []
  for (const text of full.split(',')) {
    const words = text.trim().split(/\s+/).filter(Boolean)
    while (NAME_TITLE.test(words[0] ?? '')) {
      words.shift()
      titled = true
    }
    const before = parts.flat().length
    const isSuffix = (word: string, index: number) => {
      const plain = word.replace(/\./g, '')
      return (
        NAME_SUFFIX.test(plain) ||
        // In capitals "NGUYEN VAN DO" may be all name.
        (PERHAPS_SUFFIX.test(plain) &&
          before + index >= 2 &&
          (before > 0 || /\p{Ll}/u.test(full)))
      )
    }
    let end = words.length
    while (end > 0 && isSuffix(words[end - 1], end - 1)) end -= 1
    if (end > 0) parts.push(words.slice(0, end))
  }
  return { parts, titled }
}

/**
 * Splits a full name into given and family parts. "Doe, Jane" is family-first;
 * so are Chinese, Japanese and Korean names in their own script; otherwise the
 * last word (with any particles before it) is the family name.
 * Middle initials ("Q.") are dropped; middle names stay with the given name.
 * Titles ("Dr.") and suffixes ("Jr.", "PhD") belong to neither. "Dr. Doe" has
 * only a family name, so its given name is empty.
 */
export function splitPersonName(
  full: string,
): { given: string; family: string } | undefined {
  const { parts, titled } = nameParts(full)
  const [words = [], ...rest] = parts
  if (rest.length > 0) {
    const given = rest.map((part) => part.join(' ')).join(', ')
    return { given, family: words.join(' ') }
  }
  if (titled && words.length === 1) return { given: '', family: words[0] }
  if (words.length < 2) return undefined
  // "山田 太郎", "김 민준": the family name comes first.
  if (/[\p{Script=Han}\p{Script=Hangul}]/u.test(full)) {
    return { family: words[0], given: words.slice(1).join(' ') }
  }
  let start = words.length - 1
  while (start > 1 && NAME_PARTICLES.has(words[start - 1].toLowerCase()))
    start -= 1
  const given = words
    .slice(0, start)
    .filter((word, index) => index === 0 || !/^[A-Za-z]\.?$/.test(word))
  return { given: given.join(' '), family: words.slice(start).join(' ') }
}

export function deriveFacts(
  facts: readonly Fact[],
  dateOrder?: DateOrder,
): ConceptFact[] {
  const byConcept = new Map<Concept, ConceptFact>()
  for (const fact of facts) {
    const concept = isOwn(fact) ? factConcept(fact.key) : undefined
    if (!concept) continue
    const existing = byConcept.get(concept)
    if (!existing || fact.confidence > existing.confidence) {
      byConcept.set(concept, { ...fact, concept })
    }
  }
  const derive = (
    concept: Concept,
    value: string | undefined,
    from: ConceptFact,
    factor: number,
  ) => {
    if (!value || byConcept.has(concept)) return
    byConcept.set(concept, {
      key: concept,
      value,
      confidence: round(from.confidence * factor),
      origin: `${DERIVED}${from.key}`,
      concept,
    })
  }

  const name = byConcept.get('name')
  const given = byConcept.get('given-name')
  const family = byConcept.get('family-name')
  if (name && (!given || !family)) {
    const split = splitPersonName(name.value)
    if (split) {
      derive('given-name', split.given, name, 0.85)
      derive('family-name', split.family, name, 0.85)
    }
  }
  if (!name && given && family) {
    const middle = byConcept.get('additional-name')
    derive(
      'name',
      [given.value, middle?.value, family.value].filter(Boolean).join(' '),
      given,
      0.95,
    )
  }

  const street =
    byConcept.get('street-address') ?? byConcept.get('address-line1')
  if (street && /[,\n;]/.test(street.value)) {
    const parsed = parseAddress(street.value)
    derive('address-line1', parsed.line1, street, 0.8)
    derive('address-line2', parsed.line2, street, 0.7)
    derive('address-level2', parsed.city, street, 0.75)
    derive('address-level1', parsed.region, street, 0.75)
    derive('postal-code', parsed.postalCode, street, 0.8)
    derive('country', parsed.country, street, 0.8)
  }

  const bday = byConcept.get('bday')
  if (bday) {
    const parsed = parseDate(bday.value, dateOrder)
    if (parsed && !parsed.ambiguous) {
      derive('bday-day', String(parsed.day), bday, 1)
      derive('bday-month', String(parsed.month), bday, 1)
      derive('bday-year', String(parsed.year), bday, 1)
    }
  }
  return [...byConcept.values()]
}

// ---------------------------------------------------------------------------
// Fields

export interface FieldConcept {
  concept: Concept
  confidence: number
  via: string
}

const isChoice = (field: FormField) =>
  field.kind === 'select' ||
  field.kind === 'radio' ||
  field.kind === 'custom-select'

/**
 * What a type=tel box asks for. Such boxes also hold a part of a phone
 * number, a fax number or another number ("ZIP code"), if their text says so.
 */
function telFieldConcept(field: FormField): FieldConcept {
  const sources: Array<[string, string]> = [
    [field.label, 'label'],
    [field.name, 'name'],
    [field.htmlId, 'id'],
  ]
  for (const [text, source] of sources) {
    const named =
      normalizeLabel(text) === 'country code'
        ? 'tel-country-code'
        : conceptFromText(text)?.concept
    if (named && (isPhonePart(named) || !mentionsPhone(text)))
      return { concept: named, confidence: 0.9, via: `${source} "${text}"` }
    if (named) break
  }
  return { concept: 'tel', confidence: 0.9, via: 'type=tel' }
}

/** Which concept a form field asks for, strongest evidence first. */
export function fieldConcept(field: FormField): FieldConcept | undefined {
  const auto = field.autocomplete
    ? conceptFromAutocomplete(field.autocomplete)
    : undefined
  // A list of calling codes is often a list of countries: see its label.
  if (auto && !(auto === 'tel-country-code' && isChoice(field)))
    return {
      concept: auto,
      confidence: 0.97,
      via: `autocomplete="${field.autocomplete}"`,
    }
  if (field.inputType === 'email')
    return { concept: 'email', confidence: 0.95, via: 'type=email' }
  if (field.inputType === 'tel') return telFieldConcept(field)
  if (field.inputType === 'url') {
    const named = conceptFromText(`${field.label} ${field.name}`)?.concept
    if (named === 'linkedin' || named === 'github' || named === 'url') {
      return { concept: named, confidence: 0.85, via: 'type=url' }
    }
    return undefined
  }

  // A select labelled "Title" with Mr/Ms options is a salutation, not a job title.
  if (
    normalizeLabel(field.label) === 'title' &&
    field.options?.some((option) =>
      /^(mr|mrs|ms|miss|dr|mx)\.?$/i.test(option.label.trim()),
    )
  ) {
    return {
      concept: 'honorific-prefix',
      confidence: 0.9,
      via: 'title options',
    }
  }

  // "Name" under "Company details", or in a box called "company_name".
  if (
    normalizeLabel(field.label) === 'name' &&
    (isCompany(field) ||
      [field.name, field.htmlId].some(
        (text) => conceptFromText(text)?.concept === 'organization',
      ))
  ) {
    return { concept: 'organization', confidence: 0.85, via: 'company name' }
  }

  const sources: Array<[string, number, string]> = [
    [field.label, 0.92, 'label'],
    [field.name, 0.85, 'name'],
    [field.htmlId, 0.8, 'id'],
    [field.placeholder, 0.75, 'placeholder'],
  ]
  for (const [text, weight, via] of sources) {
    if (!text) continue
    const hit = via === 'label' ? askedConcept(text) : conceptFromText(text)
    if (hit === 'other') return undefined
    if (hit) {
      return {
        concept: hit.concept,
        confidence: round(hit.exact ? weight : weight - 0.07),
        via: `${via} "${text}"`,
      }
    }
  }
  return undefined
}

function sensitiveReason(field: FormField): string | undefined {
  if (field.sensitive) return `${field.sensitive} field: never filled`
  if (field.inputType === 'password') return 'password field: never filled'
  if (isSensitiveAutocomplete(field.autocomplete)) {
    return 'credential/payment field: never filled'
  }
  if (isSensitiveLabel(`${field.label} ${field.name} ${field.htmlId}`)) {
    return 'credential/payment field: never filled'
  }
  return undefined
}

export interface FillPlanOptions {
  dateOrder?: DateOrder
  /** Explicit values by field id, label or name; they beat any mapping. */
  overrides?: ReadonlyArray<{ field: string; value: string }>
  /** Fields the plan includes even when hidden (default: visible only). */
  includeHidden?: boolean
  /** Internal: how the source writes decimals, when its values show it. */
  numberStyle?: NumberStyle
  /** Internal: some of its amounts may have three decimals. */
  unclearAmounts?: boolean
  /** Internal: set by buildFillPlan when the form has separate city/postcode fields. */
  splitAddress?: boolean
  /** Internal: boxes that together hold one phone number. */
  splitPhone?: ReadonlySet<string>
}

export interface FillPlan {
  entries: PlanEntry[]
  /** Facts no field used, so the agent can see what was left over. */
  unusedFacts: Fact[]
  /** Required visible fields the plan leaves empty. */
  missingRequired: string[]
  hiddenFields: number
}

function sameField(field: FormField, reference: string): boolean {
  const ref = reference.trim()
  if (ref === field.id) return true
  const key = normalizeLabel(ref)
  return (
    key.length > 0 &&
    (normalizeLabel(field.label) === key ||
      normalizeLabel(field.name) === key ||
      normalizeLabel(field.htmlId) === key)
  )
}

/** Words of a label that only ask for what the other words name. */
const ASKING_WORDS = new Set(
  'a an the you your my our please enter type give provide state select choose pick specify add fill in out what which is are do have of field value required optional'.split(
    ' ',
  ),
)

/**
 * Finds the fact a field should take: a same-label fact first, then by
 * concept. Only facts about the same person as the field are considered.
 */
function findFact(
  field: FormField,
  about: About,
  concept: FieldConcept | undefined,
  facts: readonly Fact[],
  derived: readonly ConceptFact[],
): { fact: Fact; confidence: number; concept?: Concept } | undefined {
  const labels = [field.label, field.name, field.htmlId]
    .map(normalizeLabel)
    .filter(Boolean)
  const ownField = about.people.length + about.things.length === 0
  const leaf = (fact: Fact) => fact.key.split('.').pop() ?? fact.key
  const candidates = facts.filter(
    (fact) =>
      !fact.sameLabel &&
      sameSubject(about, aboutOf(fact.key, true), concept !== undefined),
  )
  const otherQuestion = !concept && askedConcept(field.label) === 'other'
  // "Name" can ask for a person's or a company's name; so can "company.name".
  const otherDetail = (fact: Fact) => {
    const kinds = [concept?.concept, factConcept(fact.key)]
    return (
      (kinds.includes('name') && kinds.includes('organization')) ||
      // A box for the area code may sit behind the label "Phone".
      (isPhonePart(kinds[0]) && kinds[1] === 'tel') ||
      // The address does not answer "Years at current address".
      (otherQuestion && kinds[1] !== undefined)
    )
  }
  const direct =
    facts.find(
      (fact) =>
        labels.includes(normalizeLabel(fact.key)) &&
        !otherDetail(fact) &&
        // Read like the label it equals, not like a path.
        sameSubject(about, aboutOf(fact.key), true),
    ) ??
    candidates.find(
      (fact) =>
        labels.includes(normalizeLabel(leaf(fact))) && !otherDetail(fact),
    )
  if (direct) {
    return { fact: direct, confidence: 0.95, concept: concept?.concept }
  }
  if (concept) {
    const fact = ownField
      ? derived.find((item) => item.concept === concept.concept)
      : candidates.find((item) => factConcept(item.key) === concept.concept)
    if (fact)
      return { fact, confidence: concept.confidence, concept: concept.concept }
    // "Phone country code" with a list of countries to choose from.
    const country =
      ownField &&
      concept.concept === 'tel-country-code' &&
      isChoice(field) &&
      /\bcountry\b/.test(labels.join(' '))
        ? derived.find((item) => item.concept === 'country')
        : undefined
    if (country)
      return {
        fact: country,
        confidence: concept.confidence,
        concept: 'country',
      }
    // {"emergency contact": "Grace Hopper"} gives the name, nothing else.
    const named =
      !ownField && concept.concept === 'name'
        ? candidates.find(
            (item) =>
              aboutOf(item.key, true).bare && isNameLike(item.value.trim()),
          )
        : undefined
    return named && { fact: named, confidence: 0.6, concept: 'name' }
  }
  // Loose: every word of a short fact key appears in the field label.
  const label = ` ${labels[0] ?? ''} `
  const wordsOf = (fact: Fact) =>
    normalizeLabel(fact.key)
      .split(' ')
      .filter((word) => word.length > 2)
  const matches = candidates.filter((fact) => {
    if (otherDetail(fact)) return false
    const words = wordsOf(fact)
    // A name alone does not answer "Relationship to emergency contact".
    const other = aboutOf(fact.key, true)
    if (
      other.people.length > 0 &&
      other.bare &&
      !about.bare &&
      isNameLike(fact.value)
    )
      return false
    return (
      words.length > 0 &&
      words.length <= 3 &&
      words.every((word) => label.includes(` ${word} `))
    )
  })
  // One word says too little about a longer label ("Visa status" is not
  // answered by "status"), unless the rest of the label only asks for it.
  const isSure = (fact: Fact) => {
    const words = wordsOf(fact)
    return (
      words.length > 1 ||
      label
        .split(' ')
        .every(
          (word) => !word || words.includes(word) || ASKING_WORDS.has(word),
        )
    )
  }
  const sure = matches.find(isSure)
  if (sure) return { fact: sure, confidence: 0.6 }
  return matches[0] && { fact: matches[0], confidence: 0.5 }
}

type EntryBase = Pick<
  PlanEntry,
  'field' | 'label' | 'kind' | 'required' | 'current'
>
type EntryCommon = Pick<PlanEntry, 'concept' | 'source'>

function skipEntry(
  base: EntryBase,
  reason: string,
  extra: Partial<PlanEntry> = {},
): PlanEntry {
  return { ...base, action: 'skip', confidence: 0, reason, ...extra }
}

/** Where a value came from, as shown in the plan. */
function sourceLabel(fact: Fact): string {
  if (fact.origin === 'override') return 'override'
  if (fact.origin.startsWith(DERIVED)) {
    return `${fact.origin.slice(DERIVED.length)} (derived)`
  }
  return fact.key
}

function checkboxEntry(
  field: FormField,
  value: string,
  base: EntryBase,
  common: EntryCommon,
  confidence: number,
): PlanEntry {
  let wanted = parseBoolean(value)
  if (wanted === undefined && field.group) {
    // A set of boxes ("Skills": JS / Go): check the ones the fact lists.
    const listed = value.split(/[,;/]|\band\b/)
    wanted = listed.some((item) => sameChoice(item, field.label))
  }
  if (wanted === undefined)
    return skipEntry(base, `"${value}" is not yes/no`, common)
  return {
    ...base,
    ...common,
    action: wanted ? 'check' : 'uncheck',
    value: String(wanted),
    display: wanted ? 'checked' : 'unchecked',
    confidence: round(confidence),
    ...((field.value === 'true') === wanted && {
      reason: 'already in that state',
    }),
  }
}

function dateOrderFor(
  field: FormField,
  dateOrder: DateOrder | undefined,
): DateOrder | undefined {
  if (dateOrder !== undefined) return dateOrder
  const hint = dateFormatHint(
    `${field.placeholder} ${field.label} ${field.pattern ?? ''}`,
  )
  if (!hint) return undefined
  if (hint.startsWith('d')) return 'dmy'
  if (hint.startsWith('m')) return 'mdy'
  return 'ymd'
}

function multipleChoiceEntry(
  field: FormField,
  value: string,
  base: EntryBase,
  common: EntryCommon,
  confidence: number,
  dateOrder: DateOrder | undefined,
): PlanEntry {
  const choices = field.options ?? []
  const split = (text: string) =>
    text
      .split(/[,;\n]+/)
      .map((part) => part.trim())
      .filter(Boolean)
  let parts = split(value)
  if (parts.length === 1 && /\s+and\s+/i.test(parts[0] ?? '')) {
    const byAnd = (parts[0] ?? '').split(/\s+and\s+/i).map((p) => p.trim())
    if (
      byAnd.every((part) =>
        matchOption(part, choices, common.concept, dateOrder),
      )
    )
      parts = byAnd
  }
  const listed = choices
    .slice(0, 12)
    .map((option) => option.label || option.value)
    .join(', ')
  const more = choices.length > 12 ? ', …' : ''
  const mapped = parts.map((part) =>
    matchOption(part, choices, common.concept, dateOrder),
  )
  const missing = parts.filter((_, index) => mapped[index] === undefined)
  if (missing.length > 0) {
    return skipEntry(
      base,
      `no option matches "${missing.join(', ')}" (options: ${listed}${more})`,
      common,
    )
  }
  const matches = mapped.filter(
    (match): match is NonNullable<typeof match> => match !== undefined,
  )
  if (matches.length === 0) {
    return skipEntry(
      base,
      `no option matches "${value}" (options: ${listed}${more})`,
      common,
    )
  }
  const unique = matches.filter(
    (match, index) =>
      matches.findIndex(
        (other) => other.option.value === match.option.value,
      ) === index,
  )
  const values = unique.map((match) => match.option.value)
  const labels = unique.map((match) => match.option.label || match.option.value)
  const vias = [...new Set(unique.map((match) => match.via))].filter(
    (via) => via !== 'exact option',
  )
  return {
    ...base,
    ...common,
    action: 'select',
    value: values.join(', '),
    values,
    display: labels.join(', '),
    confidence: round(
      confidence * Math.min(...unique.map((match) => match.confidence)),
    ),
    ...(vias.length > 0 && { reason: `options by ${vias.join(', ')}` }),
  }
}

function choiceEntry(
  field: FormField,
  value: string,
  base: EntryBase,
  common: EntryCommon,
  confidence: number,
  dateOrder: DateOrder | undefined,
): PlanEntry {
  const choices = field.options ?? []
  const order = dateOrderFor(field, dateOrder)
  if (
    field.kind === 'select' &&
    field.inputType === 'select-multiple' &&
    choices.length > 0
  ) {
    return multipleChoiceEntry(field, value, base, common, confidence, order)
  }
  if (choices.length === 0) {
    // Custom dropdowns often render options only once opened.
    return {
      ...base,
      ...common,
      action: 'select',
      value,
      display: value,
      confidence: round(confidence * 0.7),
      reason: 'options load when the dropdown opens; matched by text on apply',
    }
  }
  const match = matchOption(value, choices, common.concept, order)
  if (!match) {
    const listed = choices
      .slice(0, 12)
      .map((option) => option.label || option.value)
      .join(', ')
    const more = choices.length > 12 ? ', …' : ''
    return skipEntry(
      base,
      `no option matches "${value}" (options: ${listed}${more})`,
      common,
    )
  }
  return {
    ...base,
    ...common,
    action: 'select',
    value: match.option.value,
    display: match.option.label || match.option.value,
    confidence: round(confidence * match.confidence),
    ...(match.via !== 'exact option' && { reason: `option by ${match.via}` }),
  }
}

function entryFor(
  field: FormField,
  about: About,
  facts: readonly Fact[],
  derived: readonly ConceptFact[],
  options: FillPlanOptions,
): PlanEntry {
  const base: EntryBase = {
    field: field.id,
    label:
      field.label ||
      field.name ||
      field.htmlId ||
      field.placeholder ||
      field.id,
    kind: field.kind,
    required: field.required,
    current: field.value,
  }
  const blocked =
    sensitiveReason(field) ??
    (field.disabled ? 'disabled' : field.readOnly ? 'read-only' : undefined)
  if (blocked) return skipEntry(base, blocked)

  const concept = fieldConcept(field)
  const override = options.overrides?.find((item) =>
    sameField(field, item.field),
  )
  const found = override
    ? {
        fact: {
          key: 'override',
          value: override.value,
          confidence: 1,
          origin: 'override',
        },
        confidence: 1,
        concept: concept?.concept,
      }
    : findFact(field, about, concept, facts, derived)
  if (!found) {
    // Say so when the document has the detail, but not surely the writer's.
    const others =
      concept &&
      about.people.length + about.things.length === 0 &&
      facts.find(
        (fact) => !isOwn(fact) && factConcept(fact.key) === concept.concept,
      )
    return skipEntry(
      base,
      others
        ? `no matching fact; "${others.key}" seems to be about somebody else`
        : 'no matching fact',
      concept ? { concept: concept.concept } : {},
    )
  }
  const { fact } = found
  const ownBox = [field.name, field.htmlId].some(
    (text) => normalizeLabel(text) === normalizeLabel(fact.key),
  )
  if (
    options.splitPhone?.has(field.id) &&
    !override &&
    !(ownBox && normalizeLabel(field.label) !== normalizeLabel(fact.key)) &&
    factConcept(fact.key) === 'tel'
  ) {
    return skipEntry(base, 'one of several boxes for one phone number', {
      concept: 'tel',
    })
  }
  const confidence = found.confidence * fact.confidence
  const common: EntryCommon = {
    ...(found.concept && { concept: found.concept }),
    source: sourceLabel(fact),
  }

  // Street fields next to separate city/postcode fields take only line 1.
  let value = fact.value
  const street =
    found.concept === 'street-address' || found.concept === 'address-line1'
  if (street && options.splitAddress && isOwn(fact) && /[,\n;]/.test(value)) {
    const line1 = derived.find((item) => item.concept === 'address-line1')
    if (line1 && line1.value !== value) value = line1.value
  }

  if (field.kind === 'checkbox') {
    return checkboxEntry(field, value, base, common, confidence)
  }
  if (isChoice(field)) {
    return choiceEntry(
      field,
      value,
      base,
      common,
      confidence,
      options.dateOrder,
    )
  }
  const numeric = field.inputType === 'number' || field.inputType === 'range'
  if (numeric && fact.next) {
    return skipEntry(
      base,
      `"${value}" may go on in the next line ("${fact.next}"); pass the plain number as an override`,
      common,
    )
  }
  // JSON numbers, the invoice parser and overrides write plain numbers.
  const plain =
    fact.plainNumber ||
    fact.origin === 'override' ||
    fact.origin === INVOICE_ORIGIN
  const adapted = adaptTextValue(
    value,
    found.concept,
    field,
    options.dateOrder,
    {
      plain,
      source: options.numberStyle,
      unclear: options.unclearAmounts,
      labels: [field.label, fact.key],
    },
  )
  if (adapted.error) return skipEntry(base, adapted.error, common)
  return {
    ...base,
    ...common,
    action: 'fill',
    value: adapted.value,
    display: adapted.value,
    confidence: round(confidence * adapted.confidence),
    ...(adapted.note && { reason: adapted.note }),
  }
}

/** Three or more phone boxes in a row behind one label hold one number. */
function splitPhoneBoxes(fields: readonly FormField[]): Set<string> {
  const split = new Set<string>()
  let run: FormField[] = []
  const close = () => {
    if (run.length >= 3) for (const field of run) split.add(field.id)
    run = []
  }
  for (const field of fields) {
    const phone =
      field.kind === 'text' &&
      normalizeLabel(field.label) !== '' &&
      fieldConcept(field)?.concept === 'tel'
    const last = run.at(-1)
    if (
      !phone ||
      (last &&
        (last.label !== field.label ||
          last.section !== field.section ||
          last.frame !== field.frame))
    )
      close()
    if (phone) run.push(field)
  }
  close()
  return split
}

/** Builds the fill plan for every field, in document order. */
export function buildFillPlan(
  fields: readonly FormField[],
  facts: readonly Fact[],
  options: FillPlanOptions = {},
): FillPlan {
  const sided = new Map(
    ([undefined, 'shipping', 'billing'] as const).map((side) => {
      const own = factsForSide(side, facts, (fact) =>
        isOwn(fact) ? factConcept(fact.key) : undefined,
      )
      return [side, { own, derived: deriveFacts(own, options.dateOrder) }]
    }),
  )
  const considered = fields.filter(
    (field) => options.includeHidden || field.visible,
  )
  const abouts = fieldsAbout(considered)
  const aboutField = (id: string): FieldAbout =>
    abouts.get(id) ?? { people: [], things: [], bare: false }
  const isOwnField = (id: string) =>
    aboutField(id).people.length + aboutField(id).things.length === 0
  const concepts = new Set(
    considered
      .filter((field) => isOwnField(field.id))
      .map((field) => fieldConcept(field)?.concept)
      .filter(Boolean),
  )
  const splitAddress =
    concepts.has('address-level2') || concepts.has('postal-code')
  // Numbers that a program wrote show its style, not that of the source.
  const written = facts.flatMap((fact) =>
    fact.written
      ? { key: fact.key, value: fact.written }
      : fact.plainNumber || fact.origin === INVOICE_ORIGIN
        ? []
        : { key: fact.key, value: fact.value },
  )
  const numberStyle = numberStyleOf(written)
  const unclearAmounts =
    facts.some((fact) => fact.unclearAmounts) || hasUnclearAmounts(written)
  const splitPhone = splitPhoneBoxes(
    considered.filter((field) => isOwnField(field.id)),
  )
  const entries = considered.map((field) => {
    const { own = facts, derived = [] } = sided.get(fieldSide(field)) ?? {}
    return entryFor(field, aboutField(field.id), own, derived, {
      ...options,
      numberStyle,
      unclearAmounts,
      splitAddress,
      splitPhone,
    })
  })

  const used = new Set(
    entries
      .map((entry) => entry.source?.replace(/ \(derived\)$/, ''))
      .filter(Boolean),
  )
  const filledConcepts = new Set(
    entries
      .filter((entry) => entry.action !== 'skip' && isOwnField(entry.field))
      .map((entry) => entry.concept),
  )
  const unusedFacts = facts.filter((fact) => {
    if (used.has(fact.key)) return false
    const concept = isOwn(fact) ? factConcept(fact.key) : undefined
    return !(concept && filledConcepts.has(concept))
  })
  const empty = (entry: PlanEntry) =>
    entry.current === '' ||
    (entry.kind === 'checkbox' && entry.current === 'false')
  const missingRequired = entries
    .filter(
      (entry) => entry.required && entry.action === 'skip' && empty(entry),
    )
    .map((entry) => `${entry.field} ${entry.label}`)
  return {
    entries,
    unusedFacts,
    missingRequired,
    hiddenFields: fields.length - considered.length,
  }
}

export interface ReadBack {
  field: string
  label: string
  expected: string
  actual: string
  status: 'ok' | 'reformatted' | 'mismatch' | 'missing'
}

function readBackStatus(
  entry: PlanEntry,
  field: FormField,
): { status: ReadBack['status']; actual: string } {
  const expected = entry.value ?? ''
  const actual = field.value
  if (entry.action === 'check' || entry.action === 'uncheck') {
    return { status: actual === expected ? 'ok' : 'mismatch', actual }
  }
  if (entry.action === 'select') {
    if (field.inputType === 'select-multiple') {
      const selected = (field.options ?? [])
        .filter((option) => option.selected)
        .map((option) => option.value)
      const wanted = entry.values ?? [expected]
      const ok = wanted.every((value) => selected.includes(value))
      const labels = selected
        .map(
          (value) =>
            field.options?.find((item) => item.value === value)?.label ?? value,
        )
        .join(', ')
      return { status: ok ? 'ok' : 'mismatch', actual: labels }
    }
    const custom = field.kind === 'custom-select'
    const label = custom
      ? (field.options?.find((item) => item.value === actual)?.label ?? actual)
      : (field.options?.find((item) => item.selected)?.label ??
        field.options?.find((item) => item.value === actual)?.label ??
        actual)
    const wanted = entry.display ?? expected
    const ok = custom
      ? actual === expected ||
        sameChoice(label, wanted) ||
        showsChoice(actual, wanted)
      : sameChoice(label, wanted) ||
        (label === '' && actual === expected) ||
        (!field.options?.length && actual === expected)
    return { status: ok ? 'ok' : 'mismatch', actual: label }
  }
  const squash = (text: string) => text.replace(/\s+/g, ' ').trim()
  if (squash(actual) === squash(expected)) return { status: 'ok', actual }
  // A long value was read back cut short: compare its start and its length.
  if (
    field.valueLength === expected.length &&
    expected.startsWith(actual.slice(0, -1))
  ) {
    return { status: 'ok', actual }
  }
  const digits = expected.replace(/\D/g, '')
  const reformatted =
    squash(actual).toLowerCase() === squash(expected).toLowerCase() ||
    (digits.length >= 5 && digits === actual.replace(/\D/g, '')) ||
    normalizeLabel(actual) === normalizeLabel(expected)
  return { status: reformatted ? 'reformatted' : 'mismatch', actual }
}

/**
 * Compares what was written with what the page now holds. Input masks that
 * only re-punctuate ("5551234567" -> "(555) 123-4567") count as reformatted,
 * not as a mismatch.
 */
export function compareReadBack(
  entries: readonly PlanEntry[],
  after: readonly FormField[],
): ReadBack[] {
  const byId = new Map(after.map((field) => [field.id, field]))
  const results: ReadBack[] = []
  for (const entry of entries) {
    if (entry.action === 'skip' || entry.value === undefined) continue
    const field = byId.get(entry.field)
    const expected = entry.display ?? entry.value
    if (!field) {
      results.push({
        field: entry.field,
        label: entry.label,
        expected,
        actual: '',
        status: 'missing',
      })
      continue
    }
    const { status, actual } = readBackStatus(entry, field)
    results.push({
      field: entry.field,
      label: entry.label,
      expected,
      actual,
      status,
    })
  }
  return results
}
