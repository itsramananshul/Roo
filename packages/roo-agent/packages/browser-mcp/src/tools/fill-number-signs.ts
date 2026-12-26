/**
 * The sign and the currency around a number written for people: "-50 €",
 * "CHF-50.00", "$ - 50", "50.00-" and "$(50.00)" are negative, while the
 * dashes of "INV-500", "Room - 5" and "50-" say nothing for sure.
 */

const CODES =
  'eur|usd|gbp|jpy|inr|cad|aud|nzd|sgd|hkd|chf|sek|nok|dkk|pln|czk|cny|brl|mxn|zar|huf|ils|rub|krw|ars|try|thb|idr|myr|twd|clp|cop|ron|isk|uah|aed|sar'
const SHORT = 'rs|kr|fr'
const AFTER_ONLY = 'euros?|dollars?|pounds?|zł|kč'

/** A currency code or short name standing right before a number. */
export const CURRENCY_CODE = new RegExp(
  `(?:^|[^\\p{L}])(?:${CODES}|${SHORT})\\.?$`,
  'iu',
)
export const CURRENCY = new RegExp(
  `\\p{Sc}|(?<!\\p{L})(?:${CODES}|${SHORT}|${AFTER_ONLY})(?!\\p{L})`,
  'iu',
)

const BEFORE = `(?:\\p{L}{0,3}\\p{Sc}|(?:${CODES}|${SHORT})\\.?)`
const AFTER = `(?:\\p{L}{0,3}\\p{Sc}\\p{L}?|(?:${CODES}|${SHORT}|${AFTER_ONLY})\\.?)`
/** What stands right before ".75"; the first point of "Rs..75" is its own. */
export const BARE_CODE = `(?<!\\p{L})(?:${CODES}|${CODES.toUpperCase()}|(?:[Rr]s|[Kk]r|[Ff]r)\\.)`
const LEADING_MARK = new RegExp(`(?:^|\\P{L}|${BARE_CODE})[.,]$`, 'u')
/** "x.5" and "INV,5": only after some words is the mark surely theirs. */
export const GLUED_MARK = new RegExp(
  `\\p{L}[.,]$(?<!(?<!\\p{L})(?:${CODES}|${SHORT}|no|nr|ca|approx|vol|pos|art|fig|max|min)\\.)`,
  'iu',
)
const CURRENCY_AFTER = new RegExp(`^ ?${AFTER}(?!\\p{L})`, 'iu')
/** What follows a number and its currency. */
export const withoutCurrency = (after: string): string =>
  after.replace(CURRENCY_AFTER, '')
const ONLY_CURRENCY = new RegExp(`^(?:${BEFORE})?$`, 'iu')
/** "RS-485" and "FR-75001" are no amounts, "Rs.-500" and "kr-500" are. */
const LIKE_AN_ID = /^(?:RS|KR|FR)$/

/** A dash with nothing but a currency or a bracket between it and the number. */
const DASH_BEFORE = new RegExp(
  `^(.*?)([-–—])( ?)(?:${BEFORE} ?)?\\(?(?:${BEFORE} ?)?$`,
  'iu',
)
const DASH_AFTER = new RegExp(`^(?:-(?: (?:${AFTER}|%))?| ?${AFTER}-)$`, 'iu')
/** "50 -", "50–" and "50.00-USD" */
const UNCLEAR_AFTER = new RegExp(`^[–—]|[-–—]$|^-${AFTER}`, 'iu')
const OPEN_BRACKET = new RegExp(`^(?:${BEFORE} ?)?\\( ?(?:${BEFORE} ?)?$`, 'iu')
const CLOSED_BRACKET = new RegExp(
  `^ ?(?:${AFTER}|%)? ?\\) ?(?:${AFTER}|%)?$`,
  'iu',
)

/** Hidden characters that only set the direction of a text. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
/** "1.500,-", "50.-" and "50,–": a dash in the place of the cents. */
const DASHED_CENTS = new RegExp(
  `(\\d)([.,])[-–—]{1,2}(?![-–—\\d])(?:(?!\\p{L})|(?=${AFTER}(?!\\p{L})))`,
  'iu',
)

/** One line of plain spaces, minus signs as "-", dashed cents as digits. */
export function plainText(raw: string): string {
  const text = raw
    .replace(DIRECTION, '')
    .replace(/\s+/g, ' ')
    .replace(/[\u2212\ufe63\uff0d]/g, '-')
    .trim()
  const cents = DASHED_CENTS.exec(text)
  if (!cents) return text
  const mark = cents[2]
  const end = cents.index + 1
  // No number is longer, and a long text would be searched again and again.
  const near = text.slice(Math.max(0, end - 40), end)
  const whole = /\d[\d.,'’]*$/.exec(near)?.[0] ?? ''
  const start = end - whole.length
  const rest = text.slice(cents.index + cents[0].length)
  // ".5.-"
  if (LEADING_MARK.test(text.slice(0, start))) return text
  if (!whole.includes(mark)) return `${text.slice(0, end)}${mark}00${rest}`
  // "95.000.-": the same mark twice, so the first one groups thousands.
  return /^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/.test(whole)
    ? text.slice(0, start) + whole.replaceAll(mark, '') + rest
    : text
}

const DASH = '[-‐‑‒–—―]'
const OPEN_END = new RegExp(`${DASH}$`)
const LIST_ENTRY = new RegExp(`^${DASH} `)
const RANGE_WORD = '(?:(?:up )?to|until|till|through|bis(?: zu)?)'
const NUMBER_START = `(?:(?:ca|approx|max)\\.? )?[~≈(+]* ?(?:(?:${BEFORE}|R) ?)?[(+]*[.,]?\\d`
const STARTS_WITH_NUMBER = new RegExp(
  `^(?:(?:${RANGE_WORD}|and|or|und|oder) )?(?:${DASH} ?)?${NUMBER_START}`,
  'iu',
)
const STARTS_WITH_END = new RegExp(`^${RANGE_WORD} ${NUMBER_START}`, 'iu')

/**
 * Whether a value may go on in the next line: "$80,000-" before "$95,000".
 * In a table read cell by cell a credit of "50.00-" can stand before its
 * balance in the same way. Nothing tells the two apart, so both count.
 */
export function mayGoOn(value: string, next: string): boolean {
  const text = plainText(value)
  const line = plainText(next)
  return (
    // A line that starts with a small letter goes on with the last one.
    (OPEN_END.test(text) &&
      (STARTS_WITH_NUMBER.test(line) || /^\p{Ll}/u.test(line))) ||
    (/\d/.test(text) && STARTS_WITH_END.test(line)) ||
    // "Fees: - $50", "- $20"
    (LIST_ENTRY.test(text) && LIST_ENTRY.test(line))
  )
}

/** The sign of a number with no dash of its own before it. */
function signBehind(
  before: string,
  after: string,
  number: string,
  noAmount: boolean,
): boolean | undefined {
  if (DASH_AFTER.test(after)) {
    // "50-" may be the start of a range, "50.00-" and "50- €" are amounts.
    const amount = /[.,]/.test(number) || CURRENCY.test(before + after)
    return amount && !noAmount && ONLY_CURRENCY.test(before.trim())
      ? true
      : undefined
  }
  if (UNCLEAR_AFTER.test(after)) return undefined
  // "-R 50,00" in South Africa, but not "- about 50"
  if (/^[-–—]/.test(before)) return /^[-–]R ?$/.test(before) || undefined
  if (OPEN_BRACKET.test(before) && CLOSED_BRACKET.test(after)) return true
  // "(5 years)"
  return before.startsWith('(') && after.endsWith(')') ? undefined : false
}

/**
 * Whether the text around a number makes it negative; undefined when a dash
 * or a bracket may mean something else.
 */
export function isNegative(
  before: string,
  after: string,
  number: string,
  /** The value belongs to a label like "Reference number". */
  noAmount = false,
): boolean | undefined {
  const front = DASH_BEFORE.exec(before)
  if (!front) return signBehind(before, after, number, noAmount)
  const [, head, dash, space] = front
  // A long dash with a space may start a line of a list.
  if (dash === '—' || (dash === '–' && space)) return undefined
  if (UNCLEAR_AFTER.test(after)) return undefined
  const owner = head.replace(/[( ]+$/, '')
  if (owner === '' || ONLY_CURRENCY.test(owner)) {
    const attached = /\p{L}$/u.test(head)
    return attached && (noAmount || LIKE_AN_ID.test(head)) ? undefined : true
  }
  // "Balance -50", but not "Room - 50" or "INV-500".
  return (head.endsWith(' ') && !space && !/[-–—+/] $/.test(head)) || undefined
}
