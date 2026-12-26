/**
 * Reading a number written for people ("€1.234,50", "1 234,5", "5 years")
 * for a number box, which wants plain digits with "." as the decimal point.
 *
 * "45.000" and "3.875" look the same but mean forty-five thousand and just
 * under four. Unless something shows which style is used, such a number is
 * refused instead of guessed; so is a text that holds more than one number.
 */

/** Which character a source uses as its decimal mark. */
export type NumberStyle = 'point' | 'comma'

export interface NumberHints {
  style?: NumberStyle
  /** Limits and example of the box: only one reading may fit them. */
  min?: number
  max?: number
  placeholder?: string
}

export type ReadNumber = { value: string } | { error: string }

/** Digits with their separators; a space only counts before three digits. */
const TOKEN = /\d+(?:(?:[.,'’]| (?=\d{3}(?!\d)))\d+)*/g
/** Currencies whose amounts are written with "," between thousands. */
const COMMA_GROUPS = /[$£¥₹]|\b(?:usd|gbp|jpy|inr|cad|aud|nzd|sgd|hkd)/i
/** A currency code or short name standing right before a number. */
const CURRENCY_CODE =
  /(?:^|[^\p{L}])(?:eur|usd|gbp|jpy|inr|cad|aud|nzd|sgd|hkd|chf|sek|nok|dkk|pln|czk|cny|brl|mxn|zar|rs|kr|fr)\.?$/iu
const MULTIPLIER =
  /^(?:\s?(?:thousand|million|billion|tausend|mio|mrd|lakh|crore)\b|(?:k|m|bn)\b|\s?[百千万萬億亿兆백천만억])/i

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

/** The one reading that fits the limits or the example of the box. */
function fittingReading(
  readings: readonly string[],
  hints: NumberHints,
): string | undefined {
  const { min, max } = hints
  const inRange = readings.filter(
    (value) =>
      (min === undefined || Number(value) >= min) &&
      (max === undefined || Number(value) <= max),
  )
  if (inRange.length === 1) return inRange[0]
  const example = (hints.placeholder ?? '').match(TOKEN) ?? []
  const size = Number(example.length === 1 && readToken(example[0]).clear)
  if (!size) return undefined
  const alike = readings.filter(
    (value) => Math.abs(Math.log10(Number(value) / size)) < 1,
  )
  return alike.length === 1 ? alike[0] : undefined
}

/** The value for a number box, or why there is none. */
export function readNumber(raw: string, hints: NumberHints = {}): ReadNumber {
  const text = raw.replace(/\s+/g, ' ').replace(/−/g, '-').trim()
  // Plain digits stay as they are: IDs keep every digit and leading zero.
  if (/^-?\d+$/.test(text)) return { value: text }
  if (hints.style === 'point' && /^-?\d*\.\d+$/.test(text))
    return { value: text }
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
    (/\p{L}$/u.test(before) && !CURRENCY_CODE.test(before))
  ) {
    return { error: `"${raw}" is not one plain number` }
  }
  const negative =
    /^\(.*\)$/.test(text) || /^- ?|(?:^|\s)-(?=[^\s\p{L}]*$)/u.test(before)
  const signed = (value: string) => ({
    // Drop "1234.50" to "1234.5"; digits past a double's reach stay.
    value: `${negative ? '-' : ''}${value.length <= 15 ? String(Number(value)) : value}`,
  })

  const reading = readToken(match[0])
  if (/^-?\d*\.\d+$/.test(text) && reading.clear) return { value: text }
  if (reading.clear) return signed(reading.clear)
  const { decimal, grouped } = reading
  if (!decimal || !grouped) {
    return { error: `"${raw}" is not one plain number` }
  }
  const mark = match[0].includes(',') ? ',' : '.'
  if (hints.style)
    return signed(hints.style === styleOfMark(mark) ? decimal : grouped)
  if (mark === ',' && COMMA_GROUPS.test(text)) return signed(grouped)
  const fitting = fittingReading([decimal, grouped], hints)
  if (fitting) return signed(fitting)
  return {
    error: `"${raw}" could be ${Number(decimal)} or ${grouped}; pass the plain number as an override`,
  }
}

/**
 * The style the source's own numbers prove ("2,5" or "1.234,50" means a
 * decimal comma), or undefined when none does or they disagree.
 */
export function numberStyleOf(
  values: readonly string[],
): NumberStyle | undefined {
  const styles = new Set<NumberStyle>()
  for (const value of values) {
    const tokens = [...value.matchAll(TOKEN)]
    if (tokens.length !== 1) continue
    const before = value.slice(0, tokens[0].index).trim()
    // "Python 3.12" is no amount.
    if (!/^[-(]?\p{Sc}?$/u.test(before) && !CURRENCY_CODE.test(before)) continue
    const { style, grouped } = readToken(tokens[0][0])
    if (style) styles.add(style)
    else if (grouped && value.includes(',') && COMMA_GROUPS.test(value))
      styles.add('point')
  }
  return styles.size === 1 ? [...styles][0] : undefined
}
