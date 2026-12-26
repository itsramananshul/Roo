/**
 * What the headings of a table say about the one row below them. The row may
 * be about somebody else ("Name of child | Date of birth"), about a school, or
 * a line of goods, whose price is not the total of the invoice.
 */

import {
  conceptFromText,
  isCompanyDetail,
  normalizeLabel,
} from './fill-concepts'
import { aboutOf, COMPANY, NO_DETAIL, subjectText } from './fill-subjects'
import { contactRole } from './fill-text-people'

export interface ColumnFact {
  key: string
  value: string
  /** Surely a detail of somebody else. */
  other?: true
  /** An amount that only counts when the text states no total. */
  perhaps?: true
}

const conceptOf = (label: string) => conceptFromText(label)?.concept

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

/**
 * Whom the details next to `label` belong to: "Name of child" -> "child",
 * "Referee 2 name" -> "referee 2".
 */
export function ownerOf(label: string): string {
  if (aboutOf(label).bare) return label
  const asked = conceptFromText(label)?.phrase.replace(/^contact /, '')
  return ` ${subjectText(label)} `
    .replace(asked ? ` ${asked} ` : '', ' ')
    .trim()
    .replace(/^(?:(?:of|the|an?|your|my|our) )+/, '')
}

const isPersonName = (label: string) =>
  ['name', 'given-name', 'family-name'].includes(conceptOf(label) ?? '')

const namesPerson = (label: string) =>
  aboutOf(label).people.some((names) => !names.includes(COMPANY))

/** "Name of child", but not "Grace (referee)". */
export const asksPerson = (label: string) =>
  namesPerson(label) && conceptFromText(label) !== undefined

/** "Number of children: 2" and "Dependants: no" name nobody. */
const NOBODY = /^(?:\d+|yes|no|none|n\/?a|[-–—])$/i
const RELATIONSHIP = /^relation(?:ship)?(?: to\b.*)?$/
const RELATIVE = 'relative'
const MYSELF = /^(?:self|myself|me|applicant)$/i

/** Whether a label names a school, a hotel or another thing by itself. */
function namesThing(label: string): boolean {
  const { things, bare } = aboutOf(label)
  return (
    things.some((names) => !/^(?:birth|maiden)$/.test(names[0])) &&
    (bare || isPersonName(label) || /\b(?:previous|former)\b/i.test(label))
  )
}

/** Whether one of the columns holds the name of the writer. */
const namesWriter = (headings: readonly string[]) =>
  headings.some((label) => {
    const { people, things } = aboutOf(label)
    return isPersonName(label) && people.length + things.length === 0
  })

/** For each column, whose detail it holds when that is not the writer. */
function columnOwners(
  headings: readonly string[],
  values: readonly string[],
): Array<string | undefined> {
  const hasOwnName = namesWriter(headings)
  const named = headings.map((label, at) =>
    namesPerson(label) &&
    !NOBODY.test(values[at]) &&
    (!hasOwnName ||
      aboutOf(label).bare ||
      isPersonName(label) ||
      contactRole(label) !== undefined)
      ? ownerOf(label)
      : undefined,
  )
  const first = named.find(Boolean)
  if (first) {
    // "Name | Email | Spouse name | Phone": the first two are the writer's.
    let owner = hasOwnName ? undefined : first
    return named.map((name) => {
      owner = name ?? owner
      return owner
    })
  }
  // "Name | Relationship | Phone" is a list of relatives or contacts.
  const relation = headings.findIndex((label) =>
    RELATIONSHIP.test(normalizeLabel(label)),
  )
  if (relation >= 0 && values[relation] && !MYSELF.test(values[relation]))
    return headings.map(() => RELATIVE)
  const thing = hasOwnName ? undefined : headings.find(namesThing)
  return headings.map((label) => {
    const concept = conceptOf(label)
    return thing && concept && isCompanyDetail(concept)
      ? ownerOf(thing)
      : undefined
  })
}

/** The cells of the only row under `headings`, each with its label. */
export function columnFacts(
  headings: readonly string[],
  values: readonly string[],
): ColumnFact[] {
  const labels = headings.map((label) => label.replace(/[‘’]/g, "'"))
  const owners = columnOwners(labels, values)
  const hasOwnName = namesWriter(labels)
  return labels.flatMap((label, at): ColumnFact[] => {
    const value = values[at]
    if (!label || !value || isTaxAmount(label, value)) return []
    const concept = conceptOf(label)
    if (concept && NO_DETAIL.has(concept))
      return [
        {
          key: label,
          value,
          ...(concept === 'amount' && !isTotal(label) && { perhaps: true }),
        },
      ]
    if (aboutOf(label).people.length > 0)
      return [{ key: label, value, other: true }]
    const owner = owners[at]
    if (!owner) return [{ key: label, value }]
    const key = `${owner} ${label}`
    const { people, things } = aboutOf(key, true)
    if (people.length + things.length === 0) return []
    // "Name | Manager | Email" may still mean the email of the first.
    const sure = owner === RELATIVE || !hasOwnName
    return [{ key, value, ...(sure && { other: true }) }]
  })
}
