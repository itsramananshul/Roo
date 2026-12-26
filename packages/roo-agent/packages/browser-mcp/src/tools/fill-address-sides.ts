/**
 * Shipping and billing details of one form or document are two different
 * sets: the billing street must not end up in the shipping address.
 */

import { type Concept, normalizeLabel } from './fill-concepts'

export type Side = 'shipping' | 'billing'

const PLACE = '(?:to|address|street|city|town|state|zip|post|postal|country)'
const SIDES: ReadonlyArray<readonly [Side, RegExp]> = [
  [
    'shipping',
    new RegExp(
      `\\b(?:shipping|shipped to|ship(?= ${PLACE})|delivery|deliver to|lieferadresse|lieferanschrift|livraison)`,
    ),
  ],
  [
    'billing',
    new RegExp(
      `\\b(?:billing|billed to|bill(?= ${PLACE})|rechnungsadresse|rechnungsanschrift|facturation)`,
    ),
  ],
]

const sidesIn = (text: string): Side[] => {
  const normalized = normalizeLabel(text)
  return SIDES.filter(([, words]) => words.test(normalized)).map(
    ([side]) => side,
  )
}

/** Which side a field belongs to, by the first of its texts that names one. */
export function fieldSide(field: {
  autocomplete: string
  label: string
  name: string
  htmlId: string
  section: string
}): Side | undefined {
  const texts = [
    field.autocomplete,
    field.label,
    field.name,
    field.htmlId,
    field.section,
  ]
  for (const text of texts) {
    const sides = sidesIn(text)
    // "Shipping and billing address" is either.
    if (sides.length > 0) return sides.length === 1 ? sides[0] : undefined
  }
  return undefined
}

interface SourceFact {
  key: string
  origin: string
}

/** The side a fact names in its key, or in the heading of its text block. */
export function factSide(fact: SourceFact): Side | undefined {
  const text = fact.origin.endsWith(' block')
    ? `${fact.origin} ${fact.key}`
    : fact.key
  const sides = sidesIn(text)
  return sides.length === 1 ? sides[0] : undefined
}

const PLACES: ReadonlySet<Concept> = new Set([
  'street-address',
  'address-line1',
  'address-level2',
  'postal-code',
])
const ADDRESS: ReadonlySet<Concept> = new Set([
  ...PLACES,
  'address-line2',
  'address-level1',
  'country',
])
const NAMES: ReadonlySet<Concept> = new Set([
  'name',
  'given-name',
  'additional-name',
  'family-name',
])

/**
 * The facts a field of one side may take: its own, then those that name no
 * side, never those of the other side. Two addresses are not mixed. A field
 * that names no side takes the facts that name none, then the first side's.
 */
export function factsForSide<T extends SourceFact>(
  side: Side | undefined,
  facts: readonly T[],
  conceptOf: (fact: T) => Concept | undefined,
): readonly T[] {
  if (!facts.some(factSide)) return facts
  const plain = facts.filter((fact) => !factSide(fact))
  if (!side) {
    const first = new Map<Concept, Side | undefined>()
    const kept = [...plain, ...facts.filter((fact) => factSide(fact))].filter(
      (fact) => {
        const concept = conceptOf(fact)
        if (!concept) return true
        if (!first.has(concept)) first.set(concept, factSide(fact))
        return first.get(concept) === factSide(fact)
      },
    )
    return kept
  }
  const own = facts.filter((fact) => factSide(fact) === side)
  const concepts = (list: readonly T[]) =>
    new Set(list.map(conceptOf).filter((item) => item !== undefined))
  const given = concepts(own)
  const has = (list: ReadonlySet<Concept>, of: ReadonlySet<Concept>) =>
    [...of].some((concept) => list.has(concept))
  const twoAddresses = has(given, PLACES) && has(concepts(plain), PLACES)
  const named = has(given, NAMES)
  return [
    ...own,
    ...plain.filter((fact) => {
      const concept = conceptOf(fact)
      return !(
        concept &&
        (given.has(concept) ||
          (twoAddresses && ADDRESS.has(concept)) ||
          (named && NAMES.has(concept)))
      )
    }),
  ]
}
