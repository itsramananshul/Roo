/**
 * Whose details the cells of one table row are. A row that starts with the
 * name of a child, a manager or a school goes on with their phone and address,
 * under headings as well as with labels and values side by side. A label may
 * use a word for them that nobody foresaw ("Travel companion"). So only a row
 * that names the writer, or nobody, gives details of the writer.
 */

import {
  type Concept,
  conceptFromText,
  isCompanyDetail,
  normalizeLabel,
} from './fill-concepts'
import { aboutOf, COMPANY, NO_DETAIL, subjectText } from './fill-subjects'
import { contactRole, NAME_LINE } from './fill-text-people'

export interface OwnedFact {
  key: string
  value: string
  /** Surely a detail of somebody else. */
  other?: true
  /** Somebody no rule knows: only for a field with the very same label. */
  sameLabel?: true
}

interface Owner {
  name: string
  /** The label that names it. */
  from?: string
  /** Otherwise an email or phone next to it may still be the writer's. */
  sure: boolean
  /** What belongs to the owner: a school has no date of birth. */
  has: (concept: Concept | undefined) => boolean
}

export const conceptOf = (label: string) => conceptFromText(label)?.concept

const words = (list: string) => new Set(list.split(/\s+/))

/** Who a document calls its writer: "Applicant", "Patient name". */
const WRITER = words(
  `applicant attendee borrower buyer candidate claimant client customer delegate
  donor driver employee guest holder insured member owner participant passenger
  patient player policyholder purchaser registrant resident student pupil
  subscriber tenant traveller traveler user visitor volunteer antragsteller
  antragstellerin bewerber bewerberin kunde kundin mitarbeiter mitarbeiterin
  patientin teilnehmer teilnehmerin`,
)
/** What else stands next to "name" when it is the writer's. */
const BESIDE_NAME = words(
  `a account alias and block business capitals company complete contact current
  english family first full given ihr ihre in initial initials known last latin
  lead legal letters local main middle my name native number of official or
  policy preferred primary print printed real salutation surname the this title
  vollstandiger your 1`,
)
/** "Applicant name" is the writer also behind the name of somebody else. */
const EXPLICIT = /\b(?:applicant|candidate|your|my|antragsteller(?:in)?)\b/

/** Words for people that say nothing about how they relate to the writer. */
const PERSON =
  /\b(?:persons?|members?|companions?|drivers?|contacts?|occupants?|carers?|caregivers?|nanny|childminder|au pair|coach|assistant|chaperone?|babysitter|housekeeper|interpreter|god ?(?:parent|father|mother|child|son|daughter)|tutor|mentor|advis[eo]r|counsell?or|consultant|representative|rep|nurse|therapist|surgeon|specialist|cousin|uncle|aunt|nephew|niece|girlfriend|boyfriend|heir|executor|trustee|proxy|buddy|mate|host|interviewer|recruiter|instructor|professor|leader|officer|director|secretary|recipient|travell?er|passenger|guest|participant|attendee|student|employee|tenant|resident|owner|ansprechpartner(?:in)?|kontaktperson)\b/
/** Organisations whose phone and address stand next to their name. */
const ORGANISATION =
  /\b(?:employers?|arbeitgeber|schools?|schule|universit(?:y|ies|at)|colleges?|academy|academies|institut(?:e|es|ion|ions)?|faculty|hotels?|hospitals?|clinics?|surgery|practice|pharmacy|banks?|shops?|stores?|insurance|insurer|agency|airline)\b/
/** Names of places and things: "Building name", "File name". */
const THING_NAME =
  /\b(?:account|app|bank|brand|building|domain|estate|file|document|form|house|place|product|project|property|road|street|village|ward)\b/
/** Labels whose value is no name, though it may look like one. */
const QUALITY =
  /\b(?:age|allerg\w*|amount|answer|area|availab\w*|categor\w*|class|code|colou?r|costs?|dates?|days?|department|details|diet\w*|disabilit\w*|duration|education|end|ethnicity|experience|fees?|field|gender|grade|groups?|heard?|height|hobbies|hours?|id|initials|interests?|jobs?|kind|language|level|licen[cs]e|location|maiden|marital|meals?|method|months?|nickname|no|nr|number|occupation|options?|passport|percentage|period|place|plan|position|preferences?|preferred|price|priority|profession|pronouns|qualifications?|quantity|race|rate|reason|region|relation|relationship|religion|remarks?|residence|response|result|roles?|salary|score|section|sex|shift|signature|since|size|skills?|source|start|status|subject|suffix|time|times|titles?|tongue|topic|total|type|unit|vacancy|value|visa|weight|years?)\b/
const RELATIONSHIP = /^relation(?:ship)?(?: to\b.*)?$/
const NO_RELATION = /^(?:self|myself|me|applicant|single|married|divorced)$/i
const RELATIVE = 'relative'

/** "Number of children: 2" and "Dependants: no" name nobody. */
const NOBODY = /^(?:\d+|yes|no|none|n\/?a|[-–—])$/i
/** A label that counts people: "Number of children", "Dependants". */
const COUNTS = /\b(?:number|many|count|total|children)\b|s$/

export const isPersonName = (label: string) =>
  ['name', 'given-name', 'family-name'].includes(conceptOf(label) ?? '')

const namesPerson = (label: string) =>
  aboutOf(label).people.some((names) => !names.includes(COMPANY))

/** "Name of child", but not "Grace (referee)". */
export const asksPerson = (label: string) =>
  namesPerson(label) && conceptFromText(label) !== undefined

/** About nobody and nothing else that the word lists know. */
function isPlain(label: string, path = false): boolean {
  const { people, things } = aboutOf(label, path)
  return people.length + things.length === 0
}

/**
 * Whom the details next to `label` belong to: "Name of child" -> "child",
 * "Referee 2 name" -> "referee 2".
 */
function ownerOf(label: string): string {
  if (aboutOf(label).bare) return label
  const asked = conceptFromText(label)?.phrase.replace(/^contact /, '')
  return ` ${subjectText(label)} `
    .replace(asked ? ` ${asked} ` : '', ' ')
    .trim()
    .replace(/^(?:(?:of|the|an?|your|my|our) )+/, '')
}

/** Whether a label names the writer: "Name", "Applicant name", "Applicant". */
function isWriter(label: string): boolean {
  if (!isPlain(label)) return false
  const text = subjectText(label.replace(/\([^()]*\)/g, ' '))
  if (!conceptFromText(label))
    return text !== '' && text.split(' ').every((word) => WRITER.has(word))
  if (!isPersonName(label)) return false
  const asked = conceptFromText(label)?.phrase ?? ''
  return ` ${text} `
    .replace(` ${asked} `, ' ; ')
    .replace(/; (?:as|on|per|please|if|exactly) .*/, ' ')
    .split(/[ ;]+/)
    .every((word) => !word || WRITER.has(word) || BESIDE_NAME.has(word))
}

const isExplicit = (label: string) => EXPLICIT.test(subjectText(label))

/** Whether a value can be the name of somebody or something: no code or date. */
function mayBeName(value: string): boolean {
  return (
    /\p{L}{2}/u.test(value) &&
    !NOBODY.test(value) &&
    !/@|^https?:|^\d[\d.,/:-]*\s*\p{Ll}/u.test(value) &&
    !/^\d{1,2}\.?\s+\p{L}+\.?,?\s+\d{2,4}$/u.test(value) &&
    !(/\d/.test(value) && !/\p{L}\p{Ll}{2}/u.test(value)) &&
    conceptFromText(value)?.exact !== true
  )
}

/** Whether a label asks who somebody is in words that no list explains. */
const asksUnknown = (label: string) =>
  isPlain(label) &&
  !isWriter(label) &&
  !QUALITY.test(subjectText(label)) &&
  (conceptFromText(label) === undefined || isPersonName(label))

/** "Travel companion", "Contact person's name". */
const asksUnknownPerson = (label: string) =>
  asksUnknown(label) && PERSON.test(subjectText(label))

/** Whether a cell without a value may say whom its row is about: "Spouse". */
const isRowTitle = (label: string) =>
  namesPerson(label) ? aboutOf(label).bare : asksUnknownPerson(label)

/** Whether a cell in front of the labels of its row speaks of somebody else. */
export const mentionsPerson = (text: string) =>
  text.length <= 120 && (namesPerson(text) || asksUnknownPerson(text))

/** Whether a label with a value says who a person is, not a detail of theirs. */
const saysWho = (label: string, value: string) =>
  aboutOf(label).bare ||
  isPersonName(label) ||
  contactRole(label) !== undefined ||
  // "Eldest son: | Bob"
  (conceptFromText(label) === undefined &&
    !QUALITY.test(subjectText(label)) &&
    mayBeName(value))

const WORKPLACE = new Set<string>(['organization', 'organization-title'])
const everything = () => true
const companyDetail = (concept: Concept | undefined) =>
  concept !== undefined && isCompanyDetail(concept)
const addressPart = (concept: Concept | undefined) =>
  companyDetail(concept) &&
  !['email', 'tel', 'url', 'linkedin', 'github'].includes(concept ?? '')

/** The school, employer or earlier address that a label names. */
function thingIn(label: string, value: string): Owner | undefined {
  if (!value || NOBODY.test(value)) return undefined
  const text = subjectText(label)
  const sure = ORGANISATION.test(text)
  const { things, bare } = aboutOf(label)
  if (things.length > 0) {
    const earlier = /\b(?:previous|former)\b/.test(text)
    if (things.every((names) => /^(?:birth|maiden)$/.test(names[0])))
      return undefined
    if (!bare && !isPersonName(label) && !earlier) return undefined
    const has =
      earlier && addressPart(conceptOf(label)) ? addressPart : companyDetail
    return { name: ownerOf(label), from: label, sure, has }
  }
  if (conceptOf(label) === 'organization')
    return { name: COMPANY, sure, has: companyDetail }
  if (conceptOf(label) === 'vendor')
    return { name: 'supplier', sure, has: companyDetail }
  return sure && asksUnknown(label) && mayBeName(value)
    ? { name: ownerOf(label), from: label, sure, has: companyDetail }
    : undefined
}

interface Row {
  labels: readonly string[]
  values: readonly string[]
  /** The labels are headings: also a cell in front of the name is about it. */
  headed: boolean
  /** Whether the writer was named before a cell, or anywhere in headings. */
  knowsWriter: (at: number) => boolean
  /** The cell that says whom the names behind it are about: "Spouse | Name". */
  title: number
}

function readRow(
  labels: readonly string[],
  values: readonly string[],
  headed: boolean,
): Row {
  // "Child | 1 | First name | Bob" and "Spouse | First name: | Bob".
  const title = labels.findIndex(
    (label, at) =>
      isRowTitle(label) &&
      (values[at] === '' ||
        (/^\d$/.test(values[at]) && !COUNTS.test(subjectText(label)))) &&
      labels.slice(at + 1).some(isPersonName),
  )
  const own = labels.map(
    (label, at) =>
      isWriter(label) && (title < 0 || at < title || isExplicit(label)),
  )
  const knowsWriter = (at: number) =>
    headed ? own.includes(true) : own.slice(0, at).includes(true)
  return { labels, values, headed, knowsWriter, title }
}

/** The person that the cell at `at` names, when it is not the writer. */
function personIn(row: Row, at: number): Owner | undefined {
  const { headed, knowsWriter } = row
  const [label, value] = [row.labels[at], row.values[at]]
  const owner = { name: ownerOf(label), from: label, has: everything }
  const alone = !knowsWriter(at)
  if (at === row.title)
    return { ...owner, name: `${owner.name} ${value}`.trim(), sure: alone }
  if (namesPerson(label)) {
    if (NOBODY.test(value)) return undefined
    if (!saysWho(label, value) && !(headed && alone)) return undefined
    // Nobody may stand behind an empty "Spouse name:".
    if (!value && !headed && !aboutOf(label).bare) return undefined
    return { ...owner, sure: alone && (headed || value !== '') }
  }
  if (!mayBeName(value) || !asksUnknown(label)) return undefined
  if (asksUnknownPerson(label)) return { ...owner, sure: alone }
  // "Godparent: | Bob Smith", but not "Favourite dish: | Pancakes".
  const named = isPersonName(label) || (!headed && NAME_LINE.test(value))
  const text = subjectText(label)
  return named && !THING_NAME.test(text) && !ORGANISATION.test(text)
    ? { ...owner, sure: false }
    : undefined
}

/** The owners in a row with headings that names no person. */
function headedThings({
  labels,
  values,
  knowsWriter,
}: Row): Array<Owner | undefined> {
  if (knowsWriter(0)) return labels.map(() => undefined)
  const things = labels.map((label, at) => thingIn(label, values[at]))
  // Of "Company | School" the one that surely has its own details.
  const thing = things.find((item) => item?.sure) ?? things.find(Boolean)
  if (thing) {
    // "Email | Phone | Company": the first two are the writer's.
    const from = thing.name === COMPANY ? things.indexOf(thing) : 0
    return labels.map((_, at) => (at < from ? undefined : thing))
  }
  // Whatever it is, the other columns may be about it.
  const unknown = labels.find(
    (label, at) =>
      asksUnknown(label) &&
      conceptOf(label) === undefined &&
      mayBeName(values[at]),
  )
  if (!unknown) return labels.map(() => undefined)
  const name = ownerOf(unknown)
  const owner = { name, from: unknown, sure: false, has: everything }
  return labels.map(() => owner)
}

/** For each cell, whose detail it holds when that is not the writer. */
function ownersOf(row: Row): Array<Owner | undefined> {
  const { labels, values, headed, knowsWriter } = row
  const people = labels.map((_, at) => personIn(row, at))
  const named = people.findIndex(Boolean)
  if (named < 0) {
    // "Name | Relationship | Phone" is a list of relatives or contacts.
    const relation = labels.findIndex((label) =>
      RELATIONSHIP.test(normalizeLabel(label)),
    )
    if (values[relation] && !NO_RELATION.test(values[relation]))
      return labels.map(() => ({ name: RELATIVE, sure: true, has: everything }))
    if (headed) return headedThings(row)
  }
  // "Name | Email | Spouse name | Phone": the first two are the writer's.
  let owner = headed && !knowsWriter(0) ? people[named] : undefined
  let isPerson = owner !== undefined
  return labels.map((label, at) => {
    // "Company | Job title | Manager name | Phone": where the writer works.
    if (at < named && WORKPLACE.has(conceptOf(label) ?? '')) return undefined
    if (people[at]) {
      owner = people[at]
      isPerson = true
    } else if (isWriter(label) && isExplicit(label)) {
      owner = undefined
      isPerson = false
    } else if (!headed && !isPerson && !knowsWriter(at))
      owner = thingIn(label, values[at]) ?? owner
    return owner
  })
}

/** The cells of one row as facts, each with the person or thing it is about. */
export function ownedFacts(
  cells: ReadonlyArray<{ key: string; value: string }>,
  headed: boolean,
): OwnedFact[] {
  const labels = cells.map(({ key }) => key.replace(/[‘’]/g, "'"))
  const values = cells.map(({ value }) => value)
  const owners = ownersOf(readRow(labels, values, headed))
  return labels.map((key, at): OwnedFact => {
    const { value } = cells[at]
    const concept = conceptOf(key)
    if (concept && NO_DETAIL.has(concept)) return { key, value }
    if (aboutOf(key).people.length > 0) return { key, value, other: true }
    const owner = owners[at]
    if (owner && isPersonName(key) && asksUnknownPerson(key))
      return { key, value, other: true, sameLabel: true }
    if (!owner?.has(concept) || owner.from === key) return { key, value }
    const owned = `${owner.name} ${key}`
    return {
      key: owned,
      value,
      ...(owner.sure && { other: true }),
      ...(isPlain(owned, true) && { sameLabel: true }),
    }
  })
}
