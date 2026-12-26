/**
 * Reading a number written for people ("€1.234,50", "1 234,5", "5 years")
 * for a number box, which wants plain digits with "." as the decimal point.
 *
 * "45.000" and "3.875" look the same but mean forty-five thousand and just
 * under four. Unless something shows which style is used, such a number is
 * refused instead of guessed; so is a text that holds more than one number.
 */

import { normalizeLabel } from './fill-concepts'
import {
  BARE_CODE,
  CURRENCY,
  CURRENCY_CODE,
  GLUED_MARK,
  isNegative,
  plainText,
  withoutCurrency,
} from './fill-number-signs'
import { groupsThousands, isGroupedWon } from './fill-thousands'

/** Which character a source uses as its decimal mark. */
export type NumberStyle = 'point' | 'comma'

export interface NumberHints {
  /** The value was written by a program: "." can only be a decimal point. */
  plain?: boolean
  /** The style the source's own numbers prove. */
  source?: NumberStyle
  /** The source has other amounts that may have three decimals. */
  unclear?: boolean
  /** What the box and the source call the number. */
  labels?: readonly string[]
  /** Limits and example of the box. */
  min?: number
  max?: number
  placeholder?: string
}

export type ReadNumber = { value: string } | { error: string }

/**
 * Digits with their separators; a space only counts before three digits. The
 * mark of "$.75" belongs to the number, that of "No.5" to the word.
 */
const TOKEN = new RegExp(
  `(?:(?<![\\p{L}\\d.,'’])|(?<=${BARE_CODE}))[.,]\\d+(?![.,'’]?\\d)|\\d+(?:(?:[.,'’]| (?=\\d{3}(?!\\d)))\\d+)*`,
  'gu',
)
/** Currencies whose amounts are written with "," between thousands. */
const COMMA_GROUPS = /[$£¥₹]|\b(?:usd|gbp|jpy|inr|cad|aud|nzd|sgd|hkd)/i
const MONEY_LABEL =
  /\b(?:salary|wages?|gehalt|lohn|income|einkommen|amount|betrag|price|preis|costs?|kosten|fees?|gebuhr|summe|balance|budget|rent|miete|pay|payment|bonus|revenue|turnover|umsatz|hourly rate|daily rate)\b|\b(?:vat|mwst)\b|^(?:(?:grand|sub|invoice) ?)?total(?: due)?$/
const MEASURE_LABEL =
  /\b(?:weight|gewicht|height|grosse|hohe|length|lange|width|breite|depth|tiefe|distance|entfernung|area|flache|volume|temperature|percent|percentage|prozent|interest rate|zinssatz)\b/
const GRADE_LABEL = /\b(?:grade|gpa|score|marks?|note|schnitt)\b/
/** Numbers that often have three decimals: a grade, "3.875%", a fuel price. */
const FINE_LABEL =
  /\b(?:grade|gpa|schnitt|percent|percentage|prozent|interest rate|zinssatz)\b/
const FINE_UNIT = /^\s?(?:%|(?:percent|prozent)(?!\p{L}))/iu
const SMALL_UNIT = '(?:l|litres?|liters?|gal|gallons?|kwh)'
const UNIT_PRICE_LABEL = new RegExp(`\\b(?:per|pro|je) ${SMALL_UNIT}\\b`)
const UNIT_PRICE = new RegExp(
  `^[^\\d/]{0,8}(?:/|\\b(?:per|pro|je)\\b)\\s?${SMALL_UNIT}(?!\\p{L})`,
  'iu',
)
/** Values that hold "." or "," for other reasons than being a number. */
const NO_AMOUNT_LABEL =
  /\b(?:phone|telephone|telefon|tel|fax|mobile|time|uhrzeit|zeit|hours?|stunden|date|datum|version|room|raum|zimmer|section|chapter|id|number|nummer|no|code)\b/
/**
 * These are never below zero, and often a range: "$80,000-" is where it
 * starts. A total or a credit of "50.00-" is negative.
 */
const NO_MINUS_LABEL =
  /\b(?:salary|salaries|wages?|income|prices?|rent|budget|age|alter|weight|salarios?|sueldos?|ingresos?|precios?|alquiler|renta|presupuesto|edad|peso|salaires?|revenus?|prix|loyer|poids)\b|(?:gehalt|lohn|einkommen|preis|miete|gewicht)\b/
const CLOCK_TIME = /\b(?:uhr|am|pm|o'clock)\b/i
const MEASURE_UNIT =
  /^\s?(?:%|°|(?:kg|g|mg|lbs?|km|cm|mm|m|m²|m2|sqm|miles?|ft|l|ml|litres?|liters?|kwh|gb|mb|years?|jahre?|percent|prozent)(?![\p{L}\d]))/iu
const MULTIPLIER =
  /^(?:\s?(?:thousand|million|billion|tausend|mio|mrd|lakh|crore|cr)\b|(?:k|m|bn)\b|\s?[百千万萬億亿兆백천만억])/i

interface Reading {
  /** The number when the separators leave no doubt. */
  clear?: string
  /** Style the separators prove. */
  style?: NumberStyle
  /** Both readings when they do not: with a decimal mark, or thousands. */
  decimal?: string
  grouped?: string
}

const styleOfMark = (mark: string): NumberStyle =>
  mark === ',' ? 'comma' : 'point'

/** What one token of digits and separators can mean. */
function readToken(token: string): Reading {
  if (/^[.,]/.test(token))
    return { clear: `0.${token.slice(1)}`, style: styleOfMark(token[0]) }
  const spaced = /['’ ]/.test(token)
  if (
    spaced &&
    !/^\d{1,3}(?:(['’ ])\d{3})(?:\1\d{3})*(?:[.,]\d+)?$/.test(token)
  )
    return {}
  const text = token.replace(/['’ ]/g, '')
  const marks = text.match(/[.,]/g) ?? []
  const last = marks.at(-1)
  if (!last) return { clear: text }
  const at = text.lastIndexOf(last)
  const whole = text.slice(0, at)
  const rest = text.slice(at + 1)
  const decimal = `${whole.replace(/[.,]/g, '')}.${rest}`
  if (marks.length === 1) {
    if (!spaced && /^[1-9]\d{0,2}$/.test(whole) && rest.length === 3)
      return { decimal, grouped: whole + rest }
    return { clear: decimal, style: styleOfMark(last) }
  }
  const groups = (part: string, mark: string) =>
    new RegExp(`^\\d{1,3}(?:\\${mark}\\d{2,3})*\\${mark}\\d{3}$`).test(part)
  if (marks.every((mark) => mark === last)) {
    return groups(text, last)
      ? {
          clear: text.replace(/[.,]/g, ''),
          style: last === ',' ? 'point' : 'comma',
        }
      : {}
  }
  const other = last === ',' ? '.' : ','
  return marks.filter((mark) => mark === last).length === 1 &&
    groups(whole, other)
    ? { clear: decimal, style: styleOfMark(last) }
    : {}
}

const inLimits = (value: number, { min, max }: NumberHints) =>
  (min === undefined || value >= min) && (max === undefined || value <= max)

/** The one of the possible readings that is about as large as the example. */
function likeExample(
  readings: readonly string[],
  placeholder = '',
): string | undefined {
  const example = placeholder.match(TOKEN) ?? []
  const size = Number(example.length === 1 && readToken(example[0]).clear)
  if (!size) return undefined
  const alike = readings.filter(
    (value) => Math.abs(Math.log10(Number(value) / size)) < 1,
  )
  return alike.length === 1 ? alike[0] : undefined
}

const labelText = (label: string) => normalizeLabel(label).replace(/ß/g, 'ss')

/**
 * Whether three digits after the decimal mark are usual for a number. For
 * most they are not: next to "25.50" a salary of 45.500 is hardly 45 and a half.
 */
function hasFineDecimals(
  text: string,
  after: string,
  labels: readonly string[] = [],
): boolean {
  const said = labels.map(labelText)
  if (
    FINE_UNIT.test(after) ||
    UNIT_PRICE.test(after) ||
    said.some((label) => UNIT_PRICE_LABEL.test(label))
  )
    return true
  return (
    !CURRENCY.test(text) &&
    !said.some((label) => MONEY_LABEL.test(label)) &&
    said.some((label) => FINE_LABEL.test(label))
  )
}

/** Whether a number is negative, or why that is not clear. */
function readSign(
  before: string,
  after: string,
  number: string,
  hints: NumberHints,
): boolean | string {
  const said = (hints.labels ?? []).map(labelText)
  const noAmount = said.some((label) => NO_AMOUNT_LABEL.test(label))
  const negative = isNegative(before, after, number, noAmount)
  // "- $50 registration" is an entry of a list, "- 72.5 kg" is not.
  const words = withoutCurrency(after).replace(MEASURE_UNIT, '')
  if (negative === undefined || (/^- /.test(before) && /\p{L}{2}/u.test(words)))
    return 'is not one plain number'
  // "50.00-" may be the start of a range after all.
  if (negative && !before.includes('-') && Number(hints.min) >= 0)
    return 'looks negative, and the field takes no negative numbers'
  if (
    negative &&
    !before.includes('-') &&
    after.includes('-') &&
    said.some((label) => NO_MINUS_LABEL.test(label))
  )
    return 'may be the start of a range; pass the plain number as an override'
  return negative
}

/** Which of its two readings a number like "45.000" has, if that is clear. */
function chooseReading(
  decimal: string,
  grouped: string,
  found: {
    text: string
    before: string
    after: string
    token: string
    negative: boolean
    hints: NumberHints
  },
): string | undefined {
  const { text, before, after, token, negative, hints } = found
  const mark = token.includes(',') ? ',' : '.'
  const possible = [decimal, grouped].filter((value) =>
    inLimits(Number(value) * (negative ? -1 : 1), hints),
  )
  const hinted =
    possible.length === 1
      ? possible[0]
      : likeExample(possible, hints.placeholder)
  const labels = hints.labels ?? []
  const style =
    mark === ',' &&
    (COMMA_GROUPS.test(text) || (!hints.source && isGroupedWon(text, labels)))
      ? 'point'
      : hints.source
  // The style of the document comes first: an example of "100.00" says little
  // about how large the number is, and a limit may just be too low for it.
  const proven = style && (style === styleOfMark(mark) ? decimal : grouped)
  const thousands = groupsThousands(before, after, token, labels, hints.unclear)
  const reading = proven ?? (thousands ? grouped : hinted)
  const fine = hasFineDecimals(text, after, hints.labels)
  const usable =
    reading === decimal
      ? // Few people write 45 as "45.000".
        fine && (hinted === decimal || !decimal.endsWith('.000'))
      : proven !== undefined || !fine
  return reading && usable && possible.includes(reading) ? reading : undefined
}

/** The value for a number box, or why there is none. */
export function readNumber(raw: string, hints: NumberHints = {}): ReadNumber {
  const text = plainText(raw)
  // Plain digits stay as they are: IDs keep every digit and leading zero.
  if (/^-?\d+$/.test(text)) return { value: text }
  if (hints.plain && /^-?\d*\.\d+$/.test(text)) return { value: text }
  if (/^\d{3,}(?: \d{2,}){2,}$/.test(text)) {
    return { value: text.replace(/ /g, '') }
  }
  const tokens = [...text.matchAll(TOKEN)]
  if (tokens.length === 0) return { error: `"${raw}" is not a number` }
  const [match] = tokens
  const before = text.slice(0, match.index)
  const after = text.slice(match.index + match[0].length)
  if (
    tokens.length > 1 ||
    /[<>≤≥~±]/.test(before) ||
    MULTIPLIER.test(after) ||
    GLUED_MARK.test(before) ||
    (/\p{L}$/u.test(before) && !CURRENCY_CODE.test(before))
  ) {
    return { error: `"${raw}" is not one plain number` }
  }
  const negative = readSign(before, after, match[0], hints)
  if (typeof negative === 'string') return { error: `"${raw}" ${negative}` }
  const signed = (value: string) => ({
    // Drop "1234.50" to "1234.5"; digits past a double's reach stay.
    value: `${negative && Number(value) !== 0 ? '-' : ''}${value.length <= 15 ? String(Number(value)) : value}`,
  })

  const { clear, decimal, grouped } = readToken(match[0])
  if (/^-?\d*\.\d+$/.test(text) && clear) return { value: text }
  // "$,500" has lost its first digits.
  const cut = COMMA_GROUPS.test(text) && /^,\d{3}$/.test(match[0])
  if (clear && !cut) return signed(clear)
  if (!decimal || !grouped) {
    return { error: `"${raw}" is not one plain number` }
  }
  const reading = chooseReading(decimal, grouped, {
    text,
    before,
    after,
    token: match[0],
    negative,
    hints,
  })
  if (reading) return signed(reading)
  return {
    error: `"${raw}" could be ${Number(decimal)} or ${grouped}; pass the plain number as an override`,
  }
}

/** "03.04.", "15.03" and "03.2026" can be dates, whatever their label says. */
function mayBeDate(token: string): boolean {
  const parts = token.split('.').map(Number)
  if (parts.length !== 2) return false
  const [low, high] = parts.sort((a, b) => a - b)
  return low >= 1 && low <= 12 && (high <= 31 || (high >= 1900 && high < 2100))
}

/** What a value says about the style of its source, by its label and unit. */
function evidenceOf(label: string, raw: string): NumberStyle | undefined {
  const value = plainText(raw)
  const tokens = [...value.matchAll(TOKEN)]
  if (tokens.length !== 1) return undefined
  const [match] = tokens
  const before = value.slice(0, match.index).replace(/[-–(]/g, '').trim()
  const after = value.slice(match.index + match[0].length)
  // "Python 3.12" is no amount.
  if (!/^\p{Sc}?$/u.test(before) && !CURRENCY_CODE.test(before))
    return undefined
  const text = labelText(label)
  if (NO_AMOUNT_LABEL.test(text) || CLOCK_TIME.test(value)) return undefined
  const { style, grouped } = readToken(match[0])
  if (!style) {
    return grouped && value.includes(',') && COMMA_GROUPS.test(value)
      ? 'point'
      : undefined
  }
  const measured = MEASURE_UNIT.test(after)
  if (mayBeDate(match[0]) && !measured) {
    // "Fr 15.03." is a Friday as often as an amount in francs.
    const beside = `${before} ${/^\s?[^\s\d]*/.exec(after)?.[0] ?? ''}`
    if (!CURRENCY.test(beside.replace(/\bfr\b/gi, ''))) return undefined
  }
  return CURRENCY.test(value) ||
    (MONEY_LABEL.test(text) && !GRADE_LABEL.test(text)) ||
    MEASURE_LABEL.test(text) ||
    measured ||
    // "1.234,50" is a number whatever it counts.
    (match[0].includes('.') && match[0].includes(',')) ||
    // A grade of 3.9 is written that way in many places, 2,5 is not.
    (style === 'comma' && GRADE_LABEL.test(text))
    ? style
    : undefined
}

/**
 * The style the source's own amounts and measures prove ("72,5 kg" or
 * "1.234,50" means a decimal comma), or undefined when none does or they
 * disagree. Phone numbers, times, dates, versions and rooms prove nothing.
 */
export function numberStyleOf(
  facts: ReadonlyArray<{ key: string; value: string }>,
): NumberStyle | undefined {
  const styles = new Set(
    facts.flatMap((fact) => evidenceOf(fact.key, fact.value) ?? []),
  )
  return styles.size === 1 ? [...styles][0] : undefined
}
