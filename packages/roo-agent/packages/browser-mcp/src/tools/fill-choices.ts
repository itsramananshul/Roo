/**
 * Comparing choices for `fill_from_document`: when the text of an option (or
 * of a filled dropdown) names what the source asked for. Case, accents and
 * most punctuation do not matter; signs and numbers do, because "AB+" and
 * "AB-", "C" and "C++", or "10" and "10,000" are different choices.
 */

import { normalizeLabel } from './fill-concepts'
import { startsWithChoice } from './fill-form-page'

/** Lower case, single spaces, one kind of minus; punctuation stays. */
export function plainText(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/−/g, '-').trim().toLowerCase()
}

/** "AB+" / "AB-", "C++" / "C#", "A*" / "A", "<5" / ">5", "-5" / "5". */
const SIGN =
  /\++(?!\d)|(?<=[a-z])#|(?<=(?<![a-z])[a-z]{1,2})\*|[<>≤≥]|^-(?=\d)|(?<=[a-z\d])-(?=$|[\s),])/g
/** Currency and percent: "$100" and "€100" differ, "100" may be either. */
const UNIT = /[\p{Sc}%‰]/gu

const signsOf = (text: string) => (plainText(text).match(SIGN) ?? []).join('')
const unitsOf = (text: string) => (text.match(UNIT) ?? []).join('')

const NUMBER =
  /\d{1,3}(?:([,.'’ ])\d{3})(?:\1\d{3})*(?!\d)|(?<!\d[.,])\d+[.,]\d+(?![.,]?\d)|\d+/g
/** What follows a number and makes it a bigger one: "10k", "10 million", "10万". */
const MULTIPLIER =
  /^(?:\s?(?:thousand|million|billion|tausend|mio|mrd|lakh|crore)\b|(?:k|m|bn)\b|\s?[百千万萬億亿兆백천만억])/

/** The numbers in a text, written one way: "1,000 people" -> "1000". */
function numbersOf(text: string): string {
  const plain = plainText(text)
  return [...plain.matchAll(NUMBER)]
    .map((match) => {
      const digits = match[1]
        ? match[0].replace(/\D/g, '')
        : match[0].replace(',', '.')
      const rest = plain.slice(match.index + match[0].length)
      return digits + (MULTIPLIER.exec(rest)?.[0].trim() ?? '')
    })
    .join(' ')
}

/** Whether two texts name the same choice. */
export function sameChoice(a: string, b: string): boolean {
  if (plainText(a) === plainText(b)) return true
  const key = normalizeLabel(a)
  return (
    key !== '' &&
    key === normalizeLabel(b) &&
    signsOf(a) === signsOf(b) &&
    unitsOf(a) === unitsOf(b) &&
    numbersOf(a) === numbersOf(b)
  )
}

/** Whether an option may stand for `raw` when only part of the text matches. */
export function mayBeChoice(raw: string, label: string): boolean {
  const [signs, labelSigns] = [signsOf(raw), signsOf(label)]
  // "10" is part of "10+"; "C" is not part of "C++".
  const orMore = signs === '' && /\d\+/.test(label) && labelSigns === '+'
  const [units, labelUnits] = [unitsOf(raw), unitsOf(label)]
  const [numbers, labelNumbers] = [numbersOf(raw), numbersOf(label)]
  return (
    (signs === labelSigns || orMore) &&
    (!units || !labelUnits || units === labelUnits) &&
    (!numbers || !labelNumbers || numbers === labelNumbers)
  )
}

/**
 * An option value may be a mere position ("3" for the label "2 people"): a
 * number only counts as the value when the label does not say another number.
 */
export function valueCounts(raw: string, label: string): boolean {
  const digits = plainText(raw)
  if (!/^\d+$/.test(digits)) return true
  const numbers = numbersOf(label)
  return numbers === '' || numbers.split(' ').includes(digits)
}

/** Whether one text is the start of the other, in whole words. */
export function startsAlike(raw: string, label: string): boolean {
  const [a, b] = [plainText(raw), plainText(label)]
  if (!a || !b) return false
  if (b.startsWith(a)) return startsWithChoice(b, a)
  if (a.startsWith(b)) return startsWithChoice(a, b)
  // Written with other punctuation or accents.
  const [c, d] = [normalizeLabel(a), normalizeLabel(b)]
  return (
    c !== '' &&
    d !== '' &&
    (`${d} `.startsWith(`${c} `) || `${c} `.startsWith(`${d} `))
  )
}

/** Whether a dropdown's text shows the choice: "Team size: 10 people" for "10". */
export function showsChoice(shown: string, wanted: string): boolean {
  if (sameChoice(shown, wanted)) return true
  const [text, part] = [plainText(shown), plainText(wanted)]
  if (!part) return false
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) {
    const before = text.slice(0, at)
    if (
      !/[\p{L}\p{M}\p{N}]$|\d\s?[-–—.,/]\s?$|[<>≤≥-]$/u.test(before) &&
      startsWithChoice(text.slice(at), part)
    ) {
      return true
    }
  }
  return false
}
