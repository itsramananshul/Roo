/**
 * When "18.900 €" is eighteen thousand nine hundred. A unit price or an
 * exchange rate ("392.500 HUF") looks the same and no list of their names is
 * ever complete, so it is the other way round: such a number is only read as
 * thousands when every word of its label is known and names a whole amount.
 */

import { normalizeLabel } from './fill-concepts'
import { CURRENCY } from './fill-number-signs'

/** Currencies that group thousands with a point where they are at home. */
const POINT_GROUPS =
  '(?:R\\$|[€₩₽₺₴₫₲]|(?<!\\p{L})(?:eur|euros?|sek|nok|dkk|pln|czk|brl|huf|rub|krw|ars|try|idr|clp|cop|ron|isk|uah|kr|zł|kč)(?!\\p{L})\\.?)'
const EACH_CURRENCY = new RegExp(CURRENCY.source, 'giu')
const CURRENCY_WORD = new RegExp(`^${POINT_GROUPS}$`, 'iu')
const WON = /₩|(?<!\p{L})krw(?!\p{L})/iu
const RATE =
  /\b(?:rates?|exchange|fx|conversion|kurs|kurz|taux|change|tipo|cambio)\b|kurs\b/

const BEFORE = new RegExp(`^[-(+ ]*(${POINT_GROUPS})?[-(+ ]*$`, 'iu')
/** Behind the currency only "per year" and "gross" may follow. */
const AFTER = new RegExp(
  `^[-) ]*(${POINT_GROUPS})?[-) ]*(?:(?:/|per|pro|im|par|por|al) ?(?:year|yr|annum|month|mo|jahr|monat|an|mois|ano|año|mes)|p\\. ?a\\.?)?(?: ?(?:gross|net|brutto|netto|brut|bruto|neto))?[-) ]*$`,
  'iu',
)

/** Sums can be made of unit prices, a salary or a rent cannot. */
const SUM =
  /^(?:(?:sub)?totals?|sum|balance|(?:gesamt|netto|brutto|zwischen|end|rechnungs)?summe|(?:gesamt|rechnungs|end)betrag|gesamt(?:preis|kosten)?|saldo|suma|solde|somme)$/
const EARNED =
  /^(?:salary|salaries|wages?|income|rent|budget|revenue|turnover|(?:brutto|netto|jahres|monats|grund|gesamt|wunsch|haushalts|familien|kalt|warm)*(?:gehalt|lohn|einkommen|miete|umsatz|budget)|salario|sueldo|ingresos?|alquiler|renta|presupuesto|salaire|revenus?|loyer)$/
/** Words that change nothing about what the number is. */
const NEUTRAL =
  /^(?:what|is|your|my|our|the|in|of|amount|annual|yearly|monthly|year|month|gross|net|base|current|expected|desired|household|family|rental|grand|sub|invoice|due|account|opening|closing|jahrlich|monatlich|jahr|monat|brutto|netto|anual|mensual|bruto|neto|importe|de|del|annuel|mensuel|brut|montant|du|(?:19|20)\d\d)$/
const PRICE = /^(?:price|costs?|precio|costes?|prix|couts?|general)$/

/** "EUR/HUF" and "1 EUR in SEK" are exchange rates. */
const isPair = (label: string) => (label.match(EACH_CURRENCY) ?? []).length > 1

const LONE_AMOUNT = /(?<![\d.,])[1-9]\d{0,2}[.,]\d{3}(?![.,]?\d)/g

/** What a label names, or undefined when any of its words may be a trap. */
function wholeAmount(label: string): 'sum' | 'earned' | undefined {
  if (isPair(label)) return undefined
  const words = normalizeLabel(label).replace(/ß/g, 'ss').split(' ')
  const sum = words.some((word) => SUM.test(word))
  if (!sum && !words.some((word) => EARNED.test(word))) return undefined
  const known = words.every(
    (word) =>
      SUM.test(word) ||
      EARNED.test(word) ||
      NEUTRAL.test(word) ||
      CURRENCY_WORD.test(word) ||
      // "Total price", but not "budget price".
      (sum && PRICE.test(word)),
  )
  if (!known) return undefined
  return sum ? 'sum' : 'earned'
}

/**
 * Whether a source has other numbers with three digits behind the only mark,
 * such as a unit price of "€12.500": its total may be "€125.000" as well.
 */
export const hasUnclearAmounts = (
  facts: ReadonlyArray<{ key: string; value: string }>,
): boolean =>
  facts.some(
    ({ key, value }) =>
      /^\D*[1-9]\d{0,2}[.,]\d{3}(?!\d)\D*$/.test(value) && !wholeAmount(key),
  )

/**
 * The same for a text, with the lines that have no label: "Screws 10 x
 * €12.500". A number alone in its line belongs to the line above.
 */
export const hasUnclearAmountsInText = (lines: readonly string[]): boolean =>
  lines.some((line, index) =>
    [...line.matchAll(LONE_AMOUNT)].some((match) => {
      const front = line.slice(0, match.index)
      return !wholeAmount(
        /\p{L}{2}/u.test(front) ? front : `${lines[index - 1] ?? ''} ${front}`,
      )
    }),
  )

/** Whether the only mark of an amount, before three digits, groups thousands. */
export function groupsThousands(
  before: string,
  after: string,
  token: string,
  labels: readonly string[],
  /** The source has other amounts that may have three decimals. */
  unclear = false,
): boolean {
  // With one digit in front it can be a fuel price: "€1.899".
  if (!/^\d{2,3}\.\d{3}$/.test(token) || labels.length === 0) return false
  if (!BEFORE.exec(before)?.[1] && !AFTER.exec(after)?.[1]) return false
  if (!BEFORE.test(before) || !AFTER.test(after)) return false
  const named = labels.map(wholeAmount)
  return !named.includes(undefined) && !(unclear && named.includes('sum'))
}

/** Won has no decimals: "₩18,900", unless it is an exchange rate. */
export const isGroupedWon = (
  text: string,
  labels: readonly string[],
): boolean =>
  WON.test(text) &&
  !labels.some((label) => RATE.test(normalizeLabel(label)) || isPair(label))
