/**
 * What the headings of a table say about the one row below them. The row may
 * be about somebody else (fill-row-owners.ts), or a line of goods, whose price
 * is not the total of the invoice.
 */

import { normalizeLabel } from './fill-concepts'
import {
  conceptOf,
  type Known,
  type OwnedFact,
  ownedFacts,
} from './fill-row-owners'

export interface ColumnFact extends OwnedFact {
  /** An amount that only counts when the text states no total. */
  perhaps?: true
  /** Nobody can say what it is, only that it is not surely the writer's. */
  unread?: true
}

const GOODS =
  /^(?:qty|quantity|units|(?:(?:net|unit) )?prices?|price (?:per|each)\b.*|unit cost|menge|anzahl|(?:einzel)?preis)$/
const ITEM =
  /^(?:descriptions?|items?|products?|services?|articles?|goods|particulars|tasks?|activity|beschreibung|bezeichnung|artikel|leistung)(?: (?:name|description))?$/
const COST = /\b(?:costs?|rate|fee|charge|hours|betrag)\b/

/** Whether the rows under these headings are goods, each with its own price. */
export function listsGoods(headings: readonly string[]): boolean {
  const labels = headings.map(normalizeLabel)
  return (
    labels.some((label) => GOODS.test(label)) ||
    (labels.some((label) => ITEM.test(label)) &&
      labels.some((label) => conceptOf(label) === 'amount' || COST.test(label)))
  )
}

/** "Total due", but not "Net total" or "Amount", which a part may have too. */
export function isTotal(label: string): boolean {
  const text = normalizeLabel(label)
  return (
    conceptOf(label) === 'amount' &&
    /\b(?:total|due|balance)\b/.test(text) &&
    !/\b(?:net|sub|before|without|excl\w*|vat|tax|paid|discount|hours)\b/.test(
      text,
    )
  )
}

/** "€200.00" or "20%" under "VAT" is the tax, not the number of a company. */
const isTaxAmount = (label: string, value: string) =>
  conceptOf(label) === 'tax-id' &&
  /[€$£¥%]|[.,]\d{1,2}$|^[\d.,]{1,6}$/.test(value)

/** The cells of a row under `headings`, each with its label. */
export function columnFacts(
  headings: readonly string[],
  values: readonly string[],
  known: Known,
): ColumnFact[] {
  const cells = headings.map((key, at) => ({ key, value: values[at] }))
  return ownedFacts(cells, true, known).facts.flatMap(
    (fact, at): ColumnFact[] => {
      const label = headings[at]
      if (!label || !fact.value || isTaxAmount(label, fact.value)) return []
      const perhaps = conceptOf(label) === 'amount' && !isTotal(label)
      return [{ ...fact, ...(perhaps && { perhaps: true }) }]
    },
  )
}
