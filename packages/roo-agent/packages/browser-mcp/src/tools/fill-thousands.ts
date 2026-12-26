/**
 * When "18.900 €" is eighteen thousand nine hundred. Hardly any amount of
 * money has three decimals, so three digits behind the only mark are
 * thousands, except in unit prices ("12.500 €/kWh"), for currencies that
 * have three decimals, and where the mark is the currency's own decimal
 * mark ("$12.500" in a price list).
 */

import { CURRENCY } from './fill-number-signs'

/** Currencies that group thousands with a point where they are at home. */
const POINT_GROUPS =
  /R\$|[€₩₽₺₴₫₲]|(?<!\p{L})(?:eur|euros?|sek|nok|dkk|pln|czk|brl|huf|rub|krw|ars|try|idr|clp|cop|ron|isk|uah|kr|zł|kč)(?!\p{L})/iu
/** Won has no decimals, and its thousands are written with a comma. */
const WON = /₩|(?<!\p{L})krw(?!\p{L})/iu
const THREE_DECIMALS =
  /[₿﷼]|(?<!\p{L})(?:kwd|bhd|omr|jod|tnd|iqd|lyd|kd|bd|jd|dt|dinars?|btc|eth)(?!\p{L})/iu
/** "fr" is short for several currencies with different habits. */
const FRANC = /^fr\.?$/iu

const PER = '(?:/|(?<!\\p{L})(?:per|pro|je|par|por|al|im)(?!\\p{L}))'
/** A salary or a rent for a month or a year is no unit price. */
const PER_TIME = new RegExp(
  `${PER} ?(?:years?|yr|annum|months?|mo|jahr|monat|an|annee|année|mois|ano|año|mes)(?!\\p{L})`,
  'giu',
)
const PER_UNIT = new RegExp(
  `${PER}|(?<!\\p{L})(?:each|units?|pcs?|pieces?|stück|[km]wh|l|lit(?:er|re)s?|kg)(?!\\p{L})`,
  'iu',
)
const UNIT_LABEL =
  /\b(?:rates?|tariffs?|tarife?|hourly|exchange|shares?|stocks?|nav|funds?|quote|bid|ask|strike|fuel|gas|gasoline|petrol|diesel|electricity|energy|oil|kurs)\b|einzel|stuck|stunden|strom|benzin|kraftstoff|heizol|erdgas|arbeitspreis|grundpreis|wechselkurs|aktie|fonds/
const PRICE_LABEL = /\b(?:prices?|costs?|prix|precios?)\b|preise?\b|kosten\b/

const perUnit = (text: string) => PER_UNIT.test(text.replace(PER_TIME, ' '))

/** Whether the only mark of an amount, before three digits, groups thousands. */
export function groupsThousands(
  before: string,
  after: string,
  token: string,
  /** The labels in small letters, without accents. */
  labels: readonly string[],
): boolean {
  // With one digit in front it can be a fuel price: "€1.899".
  if (!/^\d{2,3}[.,]\d{3}$/.test(token)) return false
  const front = before.replace(/[-–(+ ]/g, '')
  const behind = CURRENCY.exec(after)
  const adjacent = behind && /^[- ]*$/.test(after.slice(0, behind.index))
  const currency = CURRENCY.test(front) ? front : adjacent ? behind[0] : ''
  if (!currency || FRANC.test(currency)) return false
  if ([before, after, ...labels].some((text) => THREE_DECIMALS.test(text)))
    return false
  if (perUnit(after)) return false
  if (labels.some((label) => UNIT_LABEL.test(label) || perUnit(label)))
    return false
  if (token.includes('.')) return POINT_GROUPS.test(currency)
  // "12,500 €" can be a price with three decimals.
  return (
    !POINT_GROUPS.test(currency) ||
    WON.test(currency) ||
    !labels.some((label) => PRICE_LABEL.test(label))
  )
}
