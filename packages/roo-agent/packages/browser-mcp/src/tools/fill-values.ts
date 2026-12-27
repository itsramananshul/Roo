/**
 * Value normalization for `fill_from_document`: turns a fact as written in a
 * document ("12 March 1990", "+44 20 7946 0958", "United Kingdom") into what
 * a particular form control accepts (a date input's YYYY-MM-DD, a digits-only
 * pattern, the option value "GB"). Pure and deterministic; nothing here reads
 * the clock or the page.
 */

import {
  mayBeChoice,
  plainText,
  sameChoice,
  startsAlike,
  valueCounts,
} from './fill-choices'
import {
  type Concept,
  canonicalSex,
  normalizeLabel,
  parseBoolean,
  resolveCountry,
  resolveNationality,
  resolveRegion,
} from './fill-concepts'
import { type NumberHints, readNumber } from './fill-numbers'
import { phoneVariants } from './fill-phones'

export type DateOrder = 'dmy' | 'mdy' | 'ymd'

export interface ParsedDate {
  year: number
  month: number
  day: number
  /** "HH:MM" when the source carried a time of day. */
  time?: string
  /** True when day and month could be swapped and nothing decided the order. */
  ambiguous: boolean
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function validDate(
  year: number,
  month: number,
  day: number,
): { year: number; month: number; day: number } | undefined {
  if (year < 1000 || year > 9999) return undefined
  if (month < 1 || month > 12) return undefined
  if (day < 1 || day > daysInMonth(year, month)) return undefined
  return { year, month, day }
}

/** Two-digit years: 00-29 are 20xx, 30-99 are 19xx (a fixed, documented pivot). */
function expandYear(raw: string): number {
  const value = Number(raw)
  if (raw.length > 2) return value
  return value < 30 ? 2000 + value : 1900 + value
}

/** "3:30 PM", "9 p.m.", "3:30:00 PM", and the start of "3:30 - 4:30 PM". */
const HALF_DAY_TIME =
  /(?<!\d)(\d{1,2})(?:[:.](\d{2}))?(?::\d{2}(?:\.\d+)?)?(?:\s*(?:[-–—]|to)\s*(\d{1,2})(?:[:.]\d{2})?)?\s*([ap])\.?\s?m\b/i

/** The first time of day in what follows a date, as "HH:MM". */
function timeOf(rest = ''): string | undefined {
  const plain = /(\d{1,2}):(\d{2})/.exec(rest)
  const half = HALF_DAY_TIME.exec(rest)
  const hour = Number(half?.[1])
  if (half && hour <= 12 && !(plain && plain.index < half.index)) {
    let afternoon = half[4].toLowerCase() === 'p'
    // "11:30 - 1 PM" starts in the morning.
    if (half[3] && Number(half[3]) % 12 < hour % 12) afternoon = !afternoon
    return `${pad((hour % 12) + (afternoon ? 12 : 0))}:${half[2] ?? '00'}`
  }
  return plain ? `${plain[1].padStart(2, '0')}:${plain[2]}` : undefined
}

/**
 * Parses the common written date shapes. Numeric day/month order is decided
 * by a value over 12, a "." separator (European convention), or `order`;
 * otherwise the result is flagged ambiguous rather than guessed.
 */
export function parseDate(
  raw: string,
  order?: DateOrder,
): ParsedDate | undefined {
  const text = raw
    .trim()
    .replace(
      /^(?:monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun)\b\.?,?\s+/i,
      '',
    )
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ,]+(.*))?$/.exec(text)
  if (iso) {
    const date = validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    return date && { ...date, time: timeOf(iso[4]), ambiguous: false }
  }

  const numeric =
    /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?:[T ,]+(.*))?$/.exec(text)
  if (numeric) {
    const first = Number(numeric[1])
    const second = Number(numeric[3])
    const year = expandYear(numeric[4])
    let resolved: DateOrder | undefined
    if (first > 12 && second <= 12) resolved = 'dmy'
    else if (second > 12 && first <= 12) resolved = 'mdy'
    else if (first === second) resolved = 'dmy'
    else if (order === 'dmy' || order === 'mdy') resolved = order
    else if (numeric[2] === '.') resolved = 'dmy'
    const [day, month] = resolved === 'mdy' ? [second, first] : [first, second]
    const date = validDate(year, month, day)
    return (
      date && {
        ...date,
        time: timeOf(numeric[5]),
        ambiguous: resolved === undefined,
      }
    )
  }

  const dayFirst =
    /^(\d{1,2})(?:st|nd|rd|th)?(?:\s+of\s+|[\s-]+)([a-z]{3,9})\.?[\s,-]+(\d{4})(?:[T ,]+(.*))?$/i.exec(
      text,
    )
  if (dayFirst) {
    const month = MONTHS[dayFirst[2].toLowerCase()]
    const date = month
      ? validDate(Number(dayFirst[3]), month, Number(dayFirst[1]))
      : undefined
    return date && { ...date, time: timeOf(dayFirst[4]), ambiguous: false }
  }

  const monthFirst =
    /^([a-z]{3,9})\.?[\s,-]+(\d{1,2})(?:st|nd|rd|th)?,?[\s,-]+(\d{4})(?:[T ,]+(.*))?$/i.exec(
      text,
    )
  if (monthFirst) {
    const month = MONTHS[monthFirst[1].toLowerCase()]
    const date = month
      ? validDate(Number(monthFirst[3]), month, Number(monthFirst[2]))
      : undefined
    return date && { ...date, time: timeOf(monthFirst[4]), ambiguous: false }
  }
  return undefined
}

/** A time of day as a <input type=time> takes it: "3:30 PM" -> "15:30". */
function parseTime(raw: string): string | undefined {
  const text = raw.trim()
  const half =
    /^(\d{1,2})(?:[:.](\d{2}))?(?::(\d{2})(?:\.\d+)?)?\s*([ap])\.?\s?m\.?$/i.exec(
      text,
    )
  const plain = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  if (!half && !plain) return undefined
  const hour = half ? Number(half[1]) : Number(plain?.[1])
  const minute = Number((half ? half[2] : plain?.[2]) ?? 0)
  const second = half ? half[3] : plain?.[3]
  if (half && (hour < 1 || hour > 12)) return undefined
  if (!half && hour > 23) return undefined
  if (minute > 59 || (second !== undefined && Number(second) > 59))
    return undefined
  const hours = half
    ? (hour % 12) + (half[4].toLowerCase() === 'p' ? 12 : 0)
    : hour
  return `${pad(hours)}:${pad(minute)}${second ? `:${second}` : ''}`
}

/** An ISO week as a <input type=week> takes it: "2026-W09". */
function parseWeek(raw: string): string | undefined {
  const match = /^(\d{4})-?w(\d{1,2})$/i.exec(raw.trim())
  if (!match) return undefined
  const week = Number(match[2])
  if (week < 1 || week > 53) return undefined
  return `${match[1]}-W${pad(week)}`
}

function isoWeek(date: ParsedDate): string {
  const day = new Date(Date.UTC(date.year, date.month - 1, date.day))
  const weekday = day.getUTCDay() || 7
  day.setUTCDate(day.getUTCDate() + 4 - weekday)
  const year = day.getUTCFullYear()
  const yearStart = Date.UTC(year, 0, 1)
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7)
  return `${year}-W${pad(week)}`
}

/** A month and year as a <input type=month> takes them: "March 2026", "2026-03". */
function parseMonth(raw: string): { year: number; month: number } | undefined {
  const text = raw.trim()
  const iso = /^(\d{4})[-/.](\d{1,2})$/.exec(text)
  const numeric = /^(\d{1,2})[-/.](\d{4})$/.exec(text)
  const nameFirst = /^([a-z]{3,9})\.?,?\s+(\d{4})$/i.exec(text)
  const yearFirst = /^(\d{4})\s+([a-z]{3,9})\.?$/i.exec(text)
  const found = iso
    ? { year: Number(iso[1]), month: Number(iso[2]) }
    : numeric
      ? { year: Number(numeric[2]), month: Number(numeric[1]) }
      : nameFirst
        ? {
            year: Number(nameFirst[2]),
            month: MONTHS[nameFirst[1].toLowerCase()],
          }
        : yearFirst
          ? {
              year: Number(yearFirst[1]),
              month: MONTHS[yearFirst[2].toLowerCase()],
            }
          : undefined
  if (!found || !found.month) return undefined
  if (found.year < 1000 || found.year > 9999) return undefined
  if (found.month < 1 || found.month > 12) return undefined
  return found
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0')

export function isoDate(date: ParsedDate): string {
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`
}

const MONTH_NAMES = [
  '',
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

const DATE_TOKEN = 'd{1,2}|m{1,4}|y{2,4}|j{2,4}|a{2,4}|t{1,2}'
const DATE_HINT = new RegExp(
  `(?<!\\p{L})(${DATE_TOKEN})((?:\\s*[./-]\\s*|\\s+)?)(${DATE_TOKEN})((?:\\s*[./-]\\s*|\\s+)?)(${DATE_TOKEN})(?!\\p{L})`,
  'iu',
)

function hintPart(token: string): { kind: string; text: string } | undefined {
  const lower = token.toLowerCase()
  if (/^d+$/.test(lower) || /^t+$/.test(lower)) {
    return { kind: 'd', text: lower.length >= 2 ? 'dd' : 'd' }
  }
  if (/^j+$/.test(lower)) {
    return lower.length >= 4
      ? { kind: 'y', text: 'yyyy' }
      : { kind: 'd', text: 'dd' }
  }
  if (/^m+$/.test(lower)) {
    const text =
      lower.length >= 4
        ? 'mmmm'
        : lower.length === 3
          ? 'mmm'
          : lower.length === 2
            ? 'mm'
            : 'm'
    return { kind: 'm', text }
  }
  if (/^y+$/.test(lower) || /^a+$/.test(lower)) {
    return { kind: 'y', text: lower.length === 2 ? 'yy' : 'yyyy' }
  }
  return undefined
}

/**
 * Reads a date layout hint such as "DD/MM/YYYY", "mm-dd-yy", "TT.MM.JJJJ",
 * "JJ/MM/AAAA", "MM / DD / YYYY", "DD-MMM-YYYY" or "MMDDYYYY" from a
 * placeholder, pattern or label. Returns undefined when there is none.
 */
export function dateFormatHint(text: string): string | undefined {
  const match = DATE_HINT.exec(text)
  if (!match) return undefined
  const raw = [match[1], match[3], match[5]]
  const parts = raw.map((part) => hintPart(part ?? ''))
  if (parts.some((part) => part === undefined)) return undefined
  const defined = parts as Array<{ kind: string; text: string }>
  if (new Set(defined.map(({ kind }) => kind)).size !== 3) return undefined
  const separatorOf = (rawSeparator: string | undefined) => {
    const punct = /[./-]/.exec(rawSeparator ?? '')
    return punct ? punct[0] : rawSeparator ? ' ' : ''
  }
  const separators = [match[2], match[4]].map(separatorOf)
  if (separators[0] !== separators[1]) return undefined
  return defined.map(({ text }) => text).join(separators[0])
}

/** Formats a date using a hint from dateFormatHint ("dd/mm/yyyy"). */
export function formatDate(date: ParsedDate, hint: string): string {
  return hint.replace(/d{1,2}|m{1,4}|y{2,4}/g, (token) => {
    if (token[0] === 'd')
      return token.length === 2 ? pad(date.day) : String(date.day)
    if (token[0] === 'm') {
      if (token.length === 4) return MONTH_NAMES[date.month] ?? ''
      if (token.length === 3) return (MONTH_NAMES[date.month] ?? '').slice(0, 3)
      return token.length === 2 ? pad(date.month) : String(date.month)
    }
    return token.length === 2 ? pad(date.year % 100) : pad(date.year, 4)
  })
}

export interface FieldShape {
  kind:
    | 'text'
    | 'textarea'
    | 'select'
    | 'radio'
    | 'checkbox'
    | 'custom-select'
    | 'contenteditable'
  inputType: string
  placeholder: string
  label: string
  pattern?: string
  maxLength?: number
  /** Limits of a number box. */
  min?: number
  max?: number
}

export interface AdaptedValue {
  value: string
  /** 0..1: how faithfully the value carries the source fact. */
  confidence: number
  note?: string
  /** Set when the value cannot be used at all. */
  error?: string
}

function patternAccepts(pattern: string | undefined, value: string): boolean {
  if (!pattern) return true
  try {
    return new RegExp(`^(?:${pattern})$`, 'v').test(value)
  } catch {
    try {
      return new RegExp(`^(?:${pattern})$`).test(value)
    } catch {
      return true
    }
  }
}

/**
 * Adapts a text value for a text-like control: date/number/tel/email inputs
 * get their canonical forms, patterns and maxlength are respected by trying
 * faithful variants rather than truncating.
 */
export function adaptTextValue(
  raw: string,
  concept: Concept | undefined,
  field: FieldShape,
  dateOrder?: DateOrder,
  /** How the source writes numbers, for a number box. */
  numbers: Pick<NumberHints, 'plain' | 'source' | 'labels' | 'unclear'> = {},
): AdaptedValue {
  const value = raw.replace(/\s+/g, ' ').trim()
  const type = field.inputType
  if (DATE_INPUTS.has(type)) return adaptDateInput(value, type, dateOrder)
  if (type !== 'number') {
    const dates =
      DATE_CONCEPTS.has(concept ?? '') ||
      (dateFormatHint(
        `${field.placeholder} ${field.label} ${field.pattern ?? ''}`,
      ) !== undefined &&
        parseDate(value, dateOrder) !== undefined)
    if (dates) return adaptDateText(value, field, dateOrder)
  }
  if (type === 'number' || type === 'range') {
    // The dashes and spaces of a phone number are not signs or separators.
    if ((concept === 'tel' || concept === 'fax') && /\d/.test(value)) {
      const digits = phoneVariants(value).find((text) => /^\d+$/.test(text))
      return digits
        ? { value: digits, confidence: 0.9 }
        : { value, confidence: 0, error: `"${value}" is not one phone number` }
    }
    const read = readNumber(value, {
      ...numbers,
      min: field.min,
      max: field.max,
      placeholder: field.placeholder,
    })
    return 'error' in read
      ? { value, confidence: 0, error: read.error }
      : { value: read.value, confidence: 0.95 }
  }
  if (type === 'email' || concept === 'email') {
    const email = /[^\s<>()@,;:"]+@[^\s<>()@,;:"]+\.[a-z]{2,}/i.exec(value)?.[0]
    if (!email) return { value, confidence: 0.3, note: 'not an email address' }
    return { value: email.toLowerCase(), confidence: 1 }
  }
  // A text area shows line breaks, so the paragraphs of a letter stay.
  const text =
    field.kind === 'textarea' ? raw.replace(/\r\n?/g, '\n').trim() : value
  const phone = type === 'tel' || concept === 'tel' || concept === 'fax'
  return adaptConstrained(text, phone, field)
}

const DATE_INPUTS = new Set(['date', 'month', 'datetime-local', 'time', 'week'])
const DATE_CONCEPTS = new Set(['bday', 'invoice-date', 'due-date'])
const ambiguousNote = (value: string) =>
  `ambiguous day/month in "${value}"; pass dateOrder ("dmy" or "mdy")`

/** <input type=date|month|datetime-local>: always the ISO form the control requires. */
function adaptDateInput(
  value: string,
  type: string,
  dateOrder?: DateOrder,
): AdaptedValue {
  if (type === 'time') {
    const time = parseTime(value)
    if (time) return { value: time, confidence: 1 }
    return { value, confidence: 0, error: `"${value}" is not a time` }
  }
  if (type === 'week') {
    const rawWeek = parseWeek(value)
    if (rawWeek) return { value: rawWeek, confidence: 1 }
    const parsed = parseDate(value, dateOrder)
    if (!parsed)
      return { value, confidence: 0, error: `"${value}" is not a date` }
    if (parsed.ambiguous)
      return {
        value: isoWeek(parsed),
        confidence: 0.35,
        note: ambiguousNote(value),
      }
    return { value: isoWeek(parsed), confidence: 1 }
  }
  if (type === 'month') {
    const month = parseMonth(value)
    if (month)
      return {
        value: `${pad(month.year, 4)}-${pad(month.month)}`,
        confidence: 1,
      }
  }
  const parsed = parseDate(value, dateOrder)
  if (!parsed)
    return { value, confidence: 0, error: `"${value}" is not a date` }
  if (parsed.ambiguous) {
    return {
      value: isoDate(parsed),
      confidence: 0.35,
      note: ambiguousNote(value),
    }
  }
  if (type === 'month')
    return { value: isoDate(parsed).slice(0, 7), confidence: 1 }
  if (type === 'datetime-local') {
    return {
      value: `${isoDate(parsed)}T${parsed.time ?? '00:00'}`,
      confidence: parsed.time ? 1 : 0.7,
      ...(!parsed.time && { note: 'no time in source; used 00:00' }),
    }
  }
  return { value: isoDate(parsed), confidence: 1 }
}

/**
 * A text box for a date: follow its layout hint ("DD/MM/YYYY") when it has
 * one, otherwise keep the date exactly as the document wrote it.
 */
const DAY_FIRST_HINTS = [
  'dd/mm/yyyy',
  'dd.mm.yyyy',
  'dd-mm-yyyy',
  'dd/mm/yy',
  'dd.mm.yy',
  'dd-mm-yy',
  'ddmmyyyy',
  'dd-mmm-yyyy',
  'dd mmm yyyy',
]
const MONTH_FIRST_HINTS = [
  'mm/dd/yyyy',
  'mm.dd.yyyy',
  'mm-dd-yyyy',
  'mm/dd/yy',
  'mm.dd.yy',
  'mm-dd-yy',
  'mmddyyyy',
  'mmm-dd-yyyy',
  'mmm dd yyyy',
]
const YEAR_FIRST_HINTS = ['yyyy-mm-dd', 'yyyy/mm/dd', 'yyyy.mm.dd', 'yyyymmdd']

function adaptDateText(
  value: string,
  field: FieldShape,
  dateOrder?: DateOrder,
): AdaptedValue {
  const parsed = parseDate(value, dateOrder)
  const hint = dateFormatHint(
    `${field.placeholder} ${field.label} ${field.pattern ?? ''}`,
  )
  const limit =
    field.maxLength !== undefined && field.maxLength > 0
      ? field.maxLength
      : undefined
  const fits = (candidate: string) =>
    patternAccepts(field.pattern, candidate) &&
    (limit === undefined || candidate.length <= limit)
  if (!parsed) return { value, confidence: 0.75 }
  if (!hint && fits(value)) return { value, confidence: 0.9 }
  const ordered =
    dateOrder === 'mdy'
      ? [...MONTH_FIRST_HINTS, ...DAY_FIRST_HINTS, ...YEAR_FIRST_HINTS]
      : [...DAY_FIRST_HINTS, ...MONTH_FIRST_HINTS, ...YEAR_FIRST_HINTS]
  const formats = [...(hint ? [hint] : []), ...ordered]
  const seen = new Set<string>()
  for (const format of formats) {
    if (seen.has(format)) continue
    seen.add(format)
    const candidate = formatDate(parsed, format)
    if (!fits(candidate)) continue
    if (parsed.ambiguous) {
      return { value: candidate, confidence: 0.35, note: ambiguousNote(value) }
    }
    return { value: candidate, confidence: format === hint ? 1 : 0.9 }
  }
  return {
    value,
    confidence: 0.4,
    note:
      limit !== undefined && value.length > limit
        ? `longer than the field's maxlength (${limit})`
        : `does not match the field's pattern ${field.pattern}`,
  }
}

/** Free text under pattern/maxlength constraints; phones try re-punctuated variants. */
function adaptConstrained(
  value: string,
  phone: boolean,
  field: FieldShape,
): AdaptedValue {
  const limit =
    field.maxLength !== undefined && field.maxLength > 0
      ? field.maxLength
      : undefined
  const fits = (candidate: string) =>
    patternAccepts(field.pattern, candidate) &&
    (limit === undefined || candidate.length <= limit)
  const accepted = (phone ? phoneVariants(value) : [value]).find(fits)
  if (accepted !== undefined) {
    return {
      value: accepted,
      confidence: accepted === value ? 1 : 0.9,
      ...(accepted !== value && { note: `reformatted from "${value}"` }),
    }
  }
  return {
    value,
    confidence: 0.4,
    note:
      limit !== undefined && value.length > limit
        ? `longer than the field's maxlength (${limit})`
        : `does not match the field's pattern ${field.pattern}`,
  }
}

export interface ChoiceOption {
  value: string
  label: string
  disabled?: boolean
}

export interface OptionMatch {
  option: ChoiceOption
  confidence: number
  via: string
}

const PLACEHOLDER_OPTION =
  /^(?:select|choose|please select|please choose|pick|--+|—+|-)\b|^\s*$/i

/**
 * Picks the option a fact refers to. Exact value/label beats concept-aware
 * aliases (country names to ISO codes, state names to abbreviations, yes/no,
 * gender words), which beat a unique prefix or containment match. Placeholder
 * entries ("Select a country") are never chosen.
 */
export function matchOption(
  raw: string,
  options: readonly ChoiceOption[],
  concept: Concept | undefined,
  dateOrder?: DateOrder,
): OptionMatch | undefined {
  const usable = options.filter(
    (option) =>
      !option.disabled &&
      !(option.value === '' && PLACEHOLDER_OPTION.test(option.label.trim())),
  )
  if (!plainText(raw)) return undefined
  if (concept === 'bday-day' || concept === 'bday-month') {
    const part = matchDatePart(raw, usable, concept)
    if (part !== 'other list') return part
  }
  // The label is what the user sees, so it beats the value behind it.
  const byValue = usable.filter((option) => valueCounts(raw, option.label))
  const plain = (text: string) => plainText(text) === plainText(raw)
  const exact =
    usable.find((option) => plain(option.label)) ??
    byValue.find((option) => plain(option.value)) ??
    usable.find((option) => sameChoice(option.label, raw)) ??
    byValue.find((option) => sameChoice(option.value, raw))
  if (exact) return { option: exact, confidence: 1, via: 'exact option' }

  const key = normalizeLabel(raw)
  if (!key) return undefined

  const aliasMatch = (
    resolve: (text: string) => string | undefined,
    via: string,
  ): OptionMatch | undefined => {
    const target = resolve(raw)
    if (!target) return undefined
    const hits = usable.filter(
      (option) =>
        resolve(option.value) === target || resolve(option.label) === target,
    )
    return hits.length >= 1
      ? { option: hits[0], confidence: 0.95, via }
      : undefined
  }

  if (concept === 'country' || concept === 'nationality') {
    const hit = aliasMatch(resolveNationality, 'country name/code')
    if (hit) return hit
  }
  if (concept === 'address-level1') {
    const hit = aliasMatch(resolveRegion, 'state/province name/code')
    if (hit) return hit
  }
  if (concept === 'sex') {
    const target = canonicalSex(raw)
    const hits = usable.filter(
      (option) =>
        canonicalSex(option.label) === target ||
        canonicalSex(option.value) === target,
    )
    if (hits.length >= 1) {
      return { option: hits[0], confidence: 0.95, via: 'gender alias' }
    }
  }
  const asBool = parseBoolean(raw)
  if (asBool !== undefined) {
    const hits = usable.filter(
      (option) =>
        parseBoolean(option.label) === asBool ||
        (byValue.includes(option) && parseBoolean(option.value) === asBool),
    )
    if (hits.length === 1) {
      return { option: hits[0], confidence: 0.9, via: 'yes/no' }
    }
  }
  if (dateOrder !== undefined || /\d/.test(raw)) {
    const date = parseDate(raw, dateOrder)
    if (date && !date.ambiguous) {
      const iso = isoDate(date)
      const hit = usable.find((option) => {
        const parsed = [option.value, option.label]
          .map((text) => parseDate(text, dateOrder))
          .find((date) => date && !date.ambiguous)
        return parsed !== undefined && isoDate(parsed) === iso
      })
      if (hit) return { option: hit, confidence: 0.9, via: 'same date' }
    }
  }

  return matchPart(raw, usable, concept)
}

/** The day or month an option's text shows: "03", "3rd", "3日", "Apr", "04 - April". */
function datePartOf(text: string, concept: 'bday-day' | 'bday-month') {
  const plain = plainText(text)
  if (concept === 'bday-month') {
    for (const word of normalizeLabel(plain).split(' '))
      if (MONTHS[word]) return MONTHS[word]
  }
  const number = /^(\d{1,2})(?!\d)/.exec(plain)?.[1]
  return number === undefined ? undefined : Number(number)
}

/**
 * The option for a day or a month. What the list shows decides; the values
 * behind it may count from 0 (April = "3"), so they are only used for options
 * whose text says nothing ("Januar"), with the list's own way of counting.
 */
function matchDatePart(
  raw: string,
  usable: readonly ChoiceOption[],
  concept: 'bday-day' | 'bday-month',
): OptionMatch | undefined | 'other list' {
  const wanted = datePartOf(raw, concept)
  if (!wanted) return 'other list'
  const found = (option: ChoiceOption | undefined) =>
    option && {
      option,
      confidence: 0.95,
      via: concept === 'bday-day' ? 'day' : 'month',
    }
  const parts = usable.map((option) => ({
    option,
    shown: datePartOf(option.label, concept),
    value: /^\d{1,2}$/.test(option.value.trim())
      ? Number(option.value)
      : undefined,
  }))
  const shown = parts.find((part) => part.shown === wanted)
  if (shown) return found(shown.option)
  const silent = parts.filter(
    (part) => part.shown === undefined && part.value !== undefined,
  )
  if (silent.length === 0) {
    return parts.some((part) => part.shown !== undefined)
      ? undefined
      : 'other list'
  }
  const known = parts.find(
    (part) => part.shown !== undefined && part.value !== undefined,
  )
  const values = parts.map((part) => part.value)
  const last = concept === 'bday-day' ? 31 : 12
  const offset =
    known?.shown !== undefined && known.value !== undefined
      ? known.shown - known.value
      : values.includes(0) && !values.includes(last)
        ? 1
        : 0
  return found(silent.find((part) => part.value === wanted - offset)?.option)
}

/** The only option whose text starts with, or holds, what was asked for. */
function matchPart(
  raw: string,
  usable: readonly ChoiceOption[],
  concept: Concept | undefined,
): OptionMatch | undefined {
  // Lower case first: "JavaScript" is one word, not "Java Script".
  const norm = (text: string) => normalizeLabel(plainText(text))
  const key = norm(raw)
  if (!key) return undefined
  const month = MONTHS[key]
  if (month) {
    // "Sept" for "September".
    const hits = usable.filter((option) => MONTHS[norm(option.label)] === month)
    if (hits.length === 1) {
      return { option: hits[0], confidence: 0.9, via: 'month' }
    }
  }

  // Part of the text matches: never another country or region ("Guinea" is
  // not "Equatorial Guinea"), another sign or another number.
  const resolve =
    concept === 'country' || concept === 'nationality'
      ? resolveNationality
      : concept === 'address-level1'
        ? resolveRegion
        : undefined
  const near = usable.filter(
    (option) =>
      mayBeChoice(raw, option.label) &&
      !(resolve?.(raw) && resolve(option.label)),
  )
  if (/^\d+$/.test(key)) {
    // "1人", "1名": a number with its unit, written without a space.
    const hits = near.filter((option) =>
      /^\d+ (?!\p{Script=Latin})\p{L}{1,2}$/u.test(norm(option.label)),
    )
    if (hits.length === 1) {
      return { option: hits[0], confidence: 0.95, via: 'number' }
    }
  }
  const prefixHits = near.filter((option) => startsAlike(raw, option.label))
  if (prefixHits.length === 1) {
    return { option: prefixHits[0], confidence: 0.7, via: 'prefix' }
  }
  const contains = near.filter((option) => {
    const label = norm(option.label)
    return (
      label.length > 2 &&
      // One letter says nothing: "C" is not "Objective C".
      !/^\p{L}$/u.test(key) &&
      (` ${label} `.includes(` ${key} `) || ` ${key} `.includes(` ${label} `))
    )
  })
  if (contains.length === 1) {
    return { option: contains[0], confidence: 0.6, via: 'contains' }
  }
  return undefined
}

export interface ParsedAddress {
  line1?: string
  line2?: string
  city?: string
  region?: string
  postalCode?: string
  country?: string
}

const POSTAL_PATTERNS: readonly RegExp[] = [
  // UK: "NW1 6XE", "SW1A 1AA"
  /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i,
  // Canada: "K1A 0B1"
  /\b([A-Z]\d[A-Z]\s?\d[A-Z]\d)\b/i,
  // Japan: "100-0001"
  /\b(\d{3}-\d{4})\b/,
  // Brazil: "01310-100"
  /\b(\d{5}-\d{3})\b/,
  // Portugal: "1000-001"
  /\b(\d{4}-\d{3})\b/,
  // US ZIP / ZIP+4
  /\b(\d{5}(?:-\d{4})?)\b/,
  // Netherlands "1012 AB"
  /\b(\d{4}\s?[A-Z]{2})\b/,
  // Generic 3-6 digit codes (DE, FR, IN, AU, ...), optionally with a dash
  /\b(\d{3}-?\d{3}|\d{4,6})\b/,
]

const UNIT_NUMBER =
  /(?:^|\s)(?:suite|ste|apt|apartment|unit|flat|room|rm|floor|fl|lot|box|#)\.?$/i

/** Ends in a province code or a Canadian postcode: "ON", "Toronto ON M5X 1A9". */
const CANADIAN_PART =
  /(?:(?:^|\s)(?:AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)|\b[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/

/**
 * What the last part of an address is. "CO", "DE" and "Georgia" are states as
 * well as countries: the way the rest is written tells which. When it does
 * not ("Atlanta, Georgia"), neither is claimed.
 */
function lastPartOf(
  parts: readonly string[],
): 'country' | 'region' | 'unclear' | undefined {
  const last = parts[parts.length - 1]
  if (parts.length < 2 || !resolveCountry(last)) return undefined
  if (!resolveRegion(last)) return 'country'
  const before = parts[parts.length - 2]
  // "Toronto, ON, CA" is Canada, but "Ontario, CA" and "LA, CA" are California.
  if (resolveCountry(last) === 'CA' && CANADIAN_PART.test(before))
    return 'country'
  // "10115 Berlin, DE", "1012 AB Amsterdam, NL", "Bangalore 560001, IN".
  if (parts.length > 2 && /^(?:[A-Z]{1,2}-)?\d{4,6}\s/.test(before))
    return 'country'
  if (/(?<!\d)\d{6}(?!\d)/.test(before)) return 'country'
  const rest = parts.slice(0, -1)
  // "12 Oak St" and "PO Box 9", but "Hauptstr. 5".
  if (
    rest.some((part) => /^(?:\d+[a-z]?\s+\D|p\.?\s?o\.?\s?box\b)/i.test(part))
  )
    return 'region'
  if (rest.some((part) => /^\D+\s\d+\s?[a-z]?$/i.test(part))) return 'country'
  return 'unclear'
}

/** Takes a country, or a state that may be read as one, off the end. */
function takeCountry(parts: string[]): ParsedAddress {
  const kind = lastPartOf(parts)
  const last = kind && parts.pop()
  return kind === 'country' || kind === 'region' ? { [kind]: last } : {}
}

/**
 * Splits a one-line or multi-line postal address into parts. Best effort:
 * the plan reports these derived parts with reduced confidence.
 */
export function parseAddress(raw: string): ParsedAddress {
  const parts = raw
    .split(/\n|,|;/)
    .map((part) => part.trim())
    .filter(Boolean)
  const result = takeCountry(parts)
  if (parts.length === 0) return result
  // Walk from the end: the postal code and city usually share the last part.
  for (let index = parts.length - 1; index >= 1; index--) {
    const part = parts[index]
    if (result.postalCode) break
    for (const pattern of POSTAL_PATTERNS) {
      const match = pattern.exec(part)
      if (!match) continue
      if (UNIT_NUMBER.test(part.slice(0, match.index).trim())) continue
      result.postalCode = match[1].toUpperCase()
      const rest = part.replace(match[0], ' ').replace(/\s+/g, ' ').trim()
      const regionMatch = /^(.*?)[\s,]+([A-Z]{2})$/.exec(rest)
      if (regionMatch && resolveRegion(regionMatch[2])) {
        result.city = regionMatch[1].trim() || undefined
        result.region = regionMatch[2]
      } else if (rest && resolveRegion(rest)) {
        result.region = rest
      } else if (rest) {
        result.city = rest
      }
      parts.splice(index, 1)
      break
    }
  }
  if (!result.city && parts.length > 1) {
    const candidate = parts[parts.length - 1]
    if (!result.region && resolveRegion(candidate) && parts.length > 2) {
      result.region = candidate
      parts.pop()
    }
    result.city = parts.pop()
  }
  result.line1 = parts.shift()
  if (parts.length) result.line2 = parts.join(', ')
  return result
}
