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
import { isCompanyName, isFullName, nameWords } from './fill-names'
import { aboutOf, COMPANY, NO_DETAIL, subjectText } from './fill-subjects'
import { contactRole } from './fill-text-people'

export interface OwnedFact {
  key: string
  value: string
  /** Surely a detail of somebody else. */
  other?: true
  /** Somebody no rule knows: only for a field with the very same label. */
  sameLabel?: true
}

export interface FactOwner {
  name: string
  /** The label that names it. */
  from?: string
  /** The words of its own name. */
  called?: readonly string[]
  /** Which names of it are said: another "First name" is the writer's. */
  names?: readonly Concept[]
  /** Otherwise an email or phone next to it may still be the writer's. */
  sure: boolean
  /** What belongs to the owner: a school has no date of birth. */
  has: (concept: Concept | undefined) => boolean
  /** A heading above the rows: "Spouse". All of them are about the spouse. */
  section?: true
}

/** Somebody that a row speaks of without saying what its cells are. */
export const somebody = (
  label: string,
  cells: readonly string[],
): FactOwner => ({
  name: ownerOf(label),
  called: cells.flatMap(nameWords),
  names: NAMES,
  sure: true,
  has: everything,
})

/** The writer's first name and family name. */
export interface Writer {
  given?: string
  family?: string
}

/** What the rows before say about the row that is read. */
export interface Known extends Writer {
  /** The company in these rows is one the writer worked for. */
  isJob?: boolean
  /** Whom the row before was about: "Phone" below "Manager" is the manager's. */
  owner?: FactOwner
}

export const conceptOf = (label: string) => conceptFromText(label)?.concept

const words = (list: string) => new Set(list.split(/\s+/))

/** Who a document calls its writer: "Applicant", "Patient name". */
const WRITER = words(
  `applicant attendee borrower buyer candidate claimant client customer delegate
  donor driver employee guest holder insured member owner participant passenger
  patient player policyholder purchaser registrant resident student pupil
  subscriber tenant traveller traveler user visitor volunteer antragsteller
  antragstellers antragstellerin bewerber bewerbers bewerberin kunde kunden
  kundin mitarbeiter mitarbeiters mitarbeiterin patienten patientin teilnehmer
  teilnehmers teilnehmerin`,
)
/** What else stands next to "name" when it is the writer's. */
const BESIDE_NAME = words(
  `a account alias and block business capitals company complete contact current
  english family first full given ihr ihre in initial initials known last latin
  lead legal letters local main middle my name native number of official or
  policy preferred primary print printed real salutation surname the this title
  vollstandiger your der des 1`,
)
/** What may stand in front of those words: "Main applicant", "Account holder". */
const BESIDE_WRITER = words(
  'a account bank first lead main official policy primary principal the this title 1',
)
/** Words for the writer that say so even next to another one: "Student applicant". */
const SELF = words(
  'applicant candidate claimant insured antragsteller antragstellers antragstellerin',
)
/** Where the words in front of a writer's word end: "Name of | the applicant". */
const BEFORE_WRITER = words(
  'and der des name names nachname of or surname vorname',
)
/** "Applicant name" is the writer also behind the name of somebody else. */
const EXPLICIT = /\b(?:applicant|candidate|your|my|antragsteller(?:in)?)\b/

/** Words for people that say nothing about how they relate to the writer. */
const PERSON =
  /\b(?:persons?|members?|companions?|drivers?|contacts?|occupants?|carers?|caregivers?|nanny|childminder|au pair|coach|assistant|chaperone?|babysitter|housekeeper|interpreter|god ?(?:parent|father|mother|child|son|daughter)|tutor|mentor|advis[eo]r|counsell?or|consultant|representative|rep|nurse|therapist|surgeon|specialist|cousin|uncle|aunt|nephew|niece|girlfriend|boyfriend|heir|executor|trustee|proxy|buddy|mate|host|interviewer|recruiter|instructor|professor|worker|guide|priest|deceased|notary|midwife|psychologist|best man|donor|clerk|lodger|homeowner|registrar|warden|broker|betreuer(?:in)?|trauzeug(?:e|in)|leader|officer|director|secretary|recipient|travell?er|passenger|guest|participant|attendee|student|employee|tenant|resident|owner|ansprechpartner(?:in)?|kontaktperson|your (?:customer|client|guest|tenant))\b/
/** Somebody else, when a name follows: "Department | Sales" says nobody. */
const WITH_NAME =
  /^(?:head of .*|(?:hr|human resources|personnel|finance|accounts) department|(?:previous|former|last) (?:tenant|owner|occupant|resident|holder|student|patient|member))(?: name)?$/
const COMPANY_CONTACT = /^(?:company|business) contact(?: name| person)?$/
/** Organisations whose phone and address stand next to their name. */
const ORGANISATION =
  /\b(?:work ?place|place of (?:work|study)|providers?|clubs?|employers?|arbeitgeber|schools?|schule|universit(?:y|ies|at)|colleges?|academy|academies|institut(?:e|es|ion|ions)?|faculty|hotels?|hospitals?|clinics?|surgery|practice|pharmacy|banks?|shops?|stores?|insurance|insurer|agency|airline|nursery|kindergarten|awarding body|(?:health|medical) cent(?:re|er)|care home|building society|garage|church|charity|embassy|law firm)\b/
/** Names of places and things: "Building name", "File name". */
const THING_NAME =
  /\b(?:account|app|bank|brand|building|domain|estate|file|document|form|house|place|product|project|property|road|street|village|ward)(?: name)?$/
/** Labels whose value is no name, though it may look like one. */
const QUALITY =
  /\b(?:age|allerg\w*|amount|answer|area|availab\w*|categor\w*|class|code|colou?r|costs?|dates?|days?|department|details|diet\w*|disabilit\w*|duration|education|end|ethnicity|experience|fees?|field|gender|grade|groups?|heard?|height|hobbies|hours?|id|initials|interests?|jobs?|kind|language|level|licen[cs]e|location|maiden|marital|meals?|method|months?|nickname|no|nr|number|occupation|options?|passport|percentage|period|place(?! of (?:work|study))|plan|position|preferences?|preferred|price|priority|profession|pronouns|qualifications?|quantity|race|rate|reason|region|relation|relationship|religion|remarks?|residence|response|result|roles?|salary|score|section|sex|shift|signature|since|size|skills?|source|start|status|subject|suffix|time|times|titles?|tongue|topic|total|type|unit|vacancy|value|visa|weight|years?)\b/
/** What people say about themselves, though the value may look like a name. */
const OWN_TOPIC =
  /\b(?:airport|arrival|birthplace|artists?|authors?|bands?|books?|films?|movies?|music|songs?|stations?|stops?|car|certificat\w*|citizenship|countr(?:y|ies)|courses?|degree|departure|destination|diploma|dish|document|favou?rite|food|headline|hobby|home ?town|industry|major|minor|modules?|motto|nationality|objective|occasion|order|personal|purpose|seat|sector|session|speciali[sz]ation|sports?|studies|study|thesis|town|training|vehicle|(?:birth|business|former|given|maiden|middle|other|pen|preferred|screen|stage|trading|user)(?: first| full| last)? names?|known as|alias|username|faith|caste|tribe|parish|denomination|konfession|shirt|t shirt|jersey|belt|hair|eyes?|blood|(?<=of )issue|issuing|native|travel|transport|flight|appl(?:y|ying|ied)|payment|package|ticket|slot|track|workshop|stand|board|branch|office(?! use)|union|contract|pattern|division|constituency|district|county|province|taluka|landmark|housing|accommodation|smoker|medications?|conditions?|make|model|breed|registration|pronoun|origin|strengths|weaknesses|expertise|awards?|publications?|goals?|motivation|instrument|voice|genre|ethnic|honours|graduation|program(?:me)?|desired|geburtsort|beruf|familienstand|staatsangehorigkeit|staatsburgerschaft|abteilung|titel|nacionalidad|estado civil|lugar|lieu|profesion|nationalite|situation|^(?:from|to|via)$)\b/
const RELATIONSHIP = /^relation(?:ship)?(?: to\b.*)?$/
const NO_RELATION = /^(?:self|myself|me|applicant|single|married|divorced)$/i
const RELATIVE = 'relative'

/** "Number of children: 2" and "Dependants: no" name nobody. */
const NOBODY = /^(?:\d+|yes|no|none|n\/?a|[-–—])$/i
/** A label that counts people: "Number of children", "Dependants". */
const COUNTS = /\b(?:number|many|count|total|children)\b|s$/

export const isPersonName = (label: string) =>
  ['name', 'given-name', 'family-name'].includes(conceptOf(label) ?? '')

export const namesPerson = (label: string) =>
  aboutOf(label).people.some((names) => !names.includes(COMPANY))

/** "Name of child", but not "Grace (referee)". */
export const asksPerson = (label: string) =>
  namesPerson(label) && conceptFromText(label) !== undefined

/** About nobody and nothing else that the word lists know. */
export function isPlain(label: string, path = false): boolean {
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
  return (
    ` ${subjectText(label)} `
      .replace(asked ? ` ${asked} ` : '', ' ')
      .trim()
      .replace(/^(?:(?:of|the|an?|your|my|our) )+/, '') || label
  )
}

/**
 * Whether the words for the writer in a label mean the writer. Next to other
 * words they mean somebody else: "Family member name", "Your customer",
 * "Owner of the company", "Family contact name".
 */
function meansWriter(text: string): boolean {
  const all = text.split(' ')
  return all.every((word, at) => {
    const isContact = word === 'contact' && all[at + 1] !== 'person'
    if (!WRITER.has(word) && !isContact) return true
    if (all[at + 1] === 'of') return false
    for (let before = at - 1; before >= 0; before--) {
      const beside = all[before]
      if (BEFORE_WRITER.has(beside)) return true
      const together = SELF.has(word) || SELF.has(beside)
      if (
        !BESIDE_WRITER.has(beside) &&
        !(together && (WRITER.has(beside) || /^(?:your|my)$/.test(beside))) &&
        !(isContact && /^(?:company|business|your)$/.test(beside))
      )
        return false
    }
    return true
  })
}

/** Whether a label names the writer: "Name", "Applicant name", "Applicant". */
export function isWriter(label: string): boolean {
  if (!isPlain(label)) return false
  const text = subjectText(label.replace(/\([^()]*\)/g, ' '))
  if (!meansWriter(text)) return false
  if (!conceptFromText(label))
    return (
      text.split(' ').some((word) => WRITER.has(word)) &&
      text
        .split(' ')
        .every((word) => WRITER.has(word) || BESIDE_WRITER.has(word))
    )
  if (!isPersonName(label)) return false
  const asked = conceptFromText(label)?.phrase ?? ''
  return ` ${text} `
    .replace(` ${asked} `, ' ; ')
    .replace(/; (?:as|on|per|please|if|exactly) .*/, ' ')
    .split(/[ ;]+/)
    .every((word) => !word || WRITER.has(word) || BESIDE_NAME.has(word))
}

export const isExplicit = (label: string) => EXPLICIT.test(subjectText(label))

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

const asksWithName = (label: string) => {
  const text = subjectText(label)
  return (
    WITH_NAME.test(text) ||
    COMPANY_CONTACT.test(text) ||
    // "Employer contact", "Contact at school"
    (/\bcontact\b/.test(text) && ORGANISATION.test(text))
  )
}

const withoutName = (text: string) => text.replace(/(?: full)? names?$/, '')

/** "travel companion", "social worker name", "introduced by". */
const isPersonWord = (text: string) =>
  PERSON.test(text) || / by$/.test(withoutName(text))

/** Whether the last word is a person: "class teacher", but not "teacher id". */
function endsWithPerson(text: string): boolean {
  const last = withoutName(text).split(' ').at(-1) ?? ''
  if (WRITER.has(last) || /^contacts?$/.test(last)) return false
  return namesPerson(last) || isPersonWord(last)
}

/** Whether a label asks how somebody or something is, not who. */
const asksQuality = (text: string) =>
  QUALITY.test(text) && !endsWithPerson(text)

/** Whether a label asks who somebody is in words that no list explains. */
function asksUnknown(label: string): boolean {
  const text = subjectText(label)
  const { people, things } = aboutOf(label)
  return (
    people.length === 0 &&
    // "Team leader" is no team.
    (things.length === 0 || endsWithPerson(text)) &&
    !isWriter(label) &&
    !asksQuality(text) &&
    (isPersonWord(text) || ORGANISATION.test(text) || !OWN_TOPIC.test(text)) &&
    (conceptFromText(label) === undefined || isPersonName(label))
  )
}

/** "Travel companion", "Contact person's name". */
const asksUnknownPerson = (label: string) =>
  asksUnknown(label) && isPersonWord(subjectText(label))

/**
 * Whether a name follows a label. "Midwife | Eva" is one, but behind words that
 * no list has it takes a full name: "Faith | Hindu", "Astronaut | Bob Smith".
 */
const mayBeNameOf = (label: string, value: string) => {
  const text = subjectText(label)
  return isPersonWord(text) || ORGANISATION.test(text)
    ? mayBeName(value)
    : isFullName(value)
}

/** Whether a cell without a value may say whom its row is about: "Spouse". */
const isRowTitle = (label: string) =>
  namesPerson(label)
    ? aboutOf(label).bare || conceptFromText(label) === undefined
    : asksUnknownPerson(label)

/** Whether a cell in front of the labels of its row speaks of somebody else. */
export const mentionsPerson = (text: string) =>
  text.length <= 120 && (namesPerson(text) || asksUnknownPerson(text))

/** The same, or a school or another organisation: "School", "Bank name". */
export const mentionsOther = (text: string) =>
  mentionsPerson(text) || thingIn(text, 'Somewhere')?.sure === true

/** Whether a cell without a value says whose name comes next: "Midwife". */
export const mayBeTitle = (text: string) =>
  mentionsOther(text) ||
  asksWithName(text) ||
  (asksUnknown(text) && text.length <= 40)

/** Whether a cell in front of a name says who that is, though nobody foresaw it. */
export const introduces = (label: string, value: string) =>
  (asksUnknown(label) && mayBeNameOf(label, value)) ||
  ((asksWithName(label) || isWriter(label)) && isFullName(value))

/** Whether a label with a value says who a person is, not a detail of theirs. */
const saysWho = (label: string, value: string) =>
  aboutOf(label).bare ||
  isPersonName(label) ||
  contactRole(label) !== undefined ||
  // "Eldest son: | Bob"
  (conceptFromText(label) === undefined &&
    !asksQuality(subjectText(label)) &&
    mayBeName(value))

const WORKPLACE = new Set<string>(['organization', 'organization-title'])
const everything = () => true
const NAMES: readonly Concept[] = ['name', 'given-name', 'family-name']
const companyDetail = (concept: Concept | undefined) =>
  concept !== undefined && isCompanyDetail(concept)
/** A company with its phone and address, until the writer is named. */
export const companyOwner = { sure: true, has: companyDetail }
const companyOrName = (concept: Concept | undefined) =>
  companyDetail(concept) || (concept !== undefined && NAMES.includes(concept))
const addressPart = (concept: Concept | undefined) =>
  companyDetail(concept) &&
  !['email', 'tel', 'url', 'linkedin', 'github'].includes(concept ?? '')

/** The school, employer or earlier address that a label names. */
function thingIn(
  label: string,
  value: string,
  isJob = false,
): FactOwner | undefined {
  if (!value || NOBODY.test(value)) return undefined
  const text = subjectText(label)
  const sure = ORGANISATION.test(text)
  const { things, bare } = aboutOf(label)
  if (things.length > 0 && !endsWithPerson(text)) {
    // "Insurance number" is no insurance.
    if (!conceptFromText(label) && QUALITY.test(text)) return undefined
    const earlier = /\b(?:previous|former)\b/.test(text)
    if (things.every((names) => /^(?:birth|maiden)$/.test(names[0])))
      return undefined
    // "Last school attended", but not "School year" or "Bank account holder".
    const named =
      conceptFromText(label) === undefined &&
      !text.split(' ').some((word) => WRITER.has(word)) &&
      mayBeName(value)
    if (!bare && !isPersonName(label) && !earlier && !named) return undefined
    const has =
      earlier && addressPart(conceptOf(label)) ? addressPart : companyDetail
    return { name: ownerOf(label), from: label, sure, has }
  }
  if (conceptOf(label) === 'organization')
    // "Company", but not "Owner of the company".
    return {
      name: COMPANY,
      sure: sure || isJob || isPersonWord(text),
      has: companyDetail,
    }
  if (conceptOf(label) === 'vendor')
    return isFullName(value)
      ? personOf(label, value)
      : { name: 'supplier', sure: true, has: companyDetail }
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
  known: Known
}

/** "Child: | 1" is the first one, "Children: | 1" is how many. */
const isOrdinal = (label: string, value: string) =>
  /^\d$/.test(value) && !COUNTS.test(subjectText(label))

function readRow(
  labels: readonly string[],
  values: readonly string[],
  headed: boolean,
  known: Known,
  isTitled: boolean,
): Row {
  // "Child | 1 | First name | Bob" and "Spouse | First name: | Bob".
  const named = labels.findIndex(
    (label, at) =>
      isRowTitle(label) &&
      (values[at] === '' || isOrdinal(label, values[at])) &&
      labels.slice(at + 1).some(isPersonName),
  )
  const title = isTitled ? 0 : named
  const own = labels.map(
    (label, at) =>
      isWriter(label) &&
      !isAnother(label, values[at], known) &&
      (title < 0 || at < title || isExplicit(label)),
  )
  const knowsWriter = (at: number) =>
    headed ? own.includes(true) : own.slice(0, at).includes(true)
  return { labels, values, headed, knowsWriter, title, known }
}

/** The writer's names in a row that is not about somebody else. */
export function writerIn(
  { labels, values }: Pick<Row, 'labels' | 'values'>,
  owners: Array<FactOwner | undefined> = [],
): Writer {
  const found: Writer = {}
  for (const [at, label] of labels.entries()) {
    if (owners[at] || !values[at] || !isPersonName(label)) continue
    if (!isWriter(label) || isCompanyName(values[at])) continue
    const all = nameWords(values[at].replace(/^([^,]+),\s*(.+)$/, '$2 $1'))
    const concept = conceptOf(label)
    if (concept !== 'family-name') found.given ??= all[0]
    if (concept !== 'given-name' && (concept === 'family-name' || all[1]))
      found.family ??= all.at(-1)
  }
  return found
}

/** "Contact: | Ada Lovelace" in the document of Ada Lovelace. */
export function isWritersName(
  value: string,
  { given, family }: Known,
): boolean {
  const all = nameWords(value)
  return !!given && !!family && all.includes(given) && all.includes(family)
}

const OTHER = 'other person'

/** "Elizabeth" is there as "Eliza" too, and nothing is missing without a name. */
const isSame = (name: string | undefined, all: readonly string[]) =>
  !name || all.some((word) => word.slice(0, 4) === name.slice(0, 4))

/**
 * Whether a label for the writer stands in front of somebody else's name, like
 * the second "Name" of a form.
 */
export function isAnother(
  label: string,
  value: string,
  { given, family }: Known,
): boolean {
  if (isExplicit(label)) return false
  if (!isWriter(label)) return false
  const concept = conceptOf(label)
  // "Preferred first name | Mia"
  if (OWN_TOPIC.test(subjectText(label))) return false
  const isPart = concept === 'given-name' || concept === 'family-name'
  if (isPart ? !given || !family : !(given ?? family)) return false
  if (!isPart && !isFullName(value)) return false
  const all = nameWords(value)
  const latin = (word = '') => /\p{Script=Latin}/u.test(word)
  return (
    all.length > 0 &&
    // The same name in another script is no other name.
    latin(all[0]) === latin(given ?? family) &&
    !(isPart
      ? all.some((word) => word === given || word === family)
      : isSame(given, all) && isSame(family, all))
  )
}

/** Whether an email has a name of the writer in it that the owner has not. */
export function isWritersEmail(
  value: string,
  known: Known,
  called: readonly string[] = [],
): boolean {
  const local = /^([^@\s]+)@/.exec(value)?.[1].toLowerCase()
  if (!local) return false
  const { given, family } = known
  const has = (name: string | undefined): name is string =>
    name !== undefined && name.length > 2 && !called.includes(name)
  return (
    (has(given) && local.split(/[^a-z]+/).includes(given)) ||
    (has(family) && local.includes(family))
  )
}

const personOf = (label: string, value: string): FactOwner => ({
  name: ownerOf(label),
  from: label,
  called: nameWords(value),
  names: mayBeName(value) ? NAMES : [],
  sure: true,
  has: everything,
})

/** "Reference number | AB12", "Referral | Google", "Pets | Cat". */
const isNoPerson = (label: string, value: string) => {
  const text = subjectText(label)
  return (
    (asksQuality(text) && !mayBeName(value)) ||
    (/^(?:referral|(?:pets?|dogs?)(?: (?:name|breed))?)$/.test(text) &&
      value !== '' &&
      !isFullName(value))
  )
}

/** The person that the cell at `at` names, when it is not the writer. */
function personIn(row: Row, at: number): FactOwner | undefined {
  const { headed, knowsWriter } = row
  const [label, value] = [row.labels[at], row.values[at]]
  const owner = personOf(label, value)
  const alone = !knowsWriter(at)
  if (at === row.title)
    return { ...owner, name: `${owner.name} ${value}`.trim() }
  if (namesPerson(label)) {
    if (NOBODY.test(value) || isNoPerson(label, value)) return undefined
    if (!saysWho(label, value) && !(headed && alone)) return undefined
    // Nobody may stand behind an empty "Spouse name:".
    if (!value && !headed && !aboutOf(label).bare) return undefined
    return { ...owner, sure: headed || value !== '' }
  }
  if (isAnother(label, value, row.known))
    return isPersonName(label)
      ? { ...owner, name: OTHER, from: undefined }
      : owner
  if (isWritersName(value, row.known)) return undefined
  if (asksWithName(label) && isFullName(value)) return owner
  if (!asksUnknown(label) || !mayBeNameOf(label, value)) return undefined
  if (asksUnknownPerson(label)) return owner
  // "Godparent: | Bob", but not "Building name: | Rose Cottage".
  const text = subjectText(label)
  return (isPersonName(label) || !headed) &&
    !THING_NAME.test(text) &&
    !ORGANISATION.test(text)
    ? owner
    : undefined
}

/** The owners in a row with headings that names no person. */
function headedThings({
  labels,
  values,
  knowsWriter,
  known,
}: Row): Array<FactOwner | undefined> {
  if (knowsWriter(0)) return labels.map(() => undefined)
  const things = labels.map((label, at) =>
    thingIn(label, values[at], known.isJob),
  )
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
  const owner = { name, from: unknown, sure: true, has: everything }
  return labels.map(() => owner)
}

/** Whether a label in a later row is about the writer again. */
function endsPart(owner: FactOwner, label: string): boolean {
  if (owner.section) return isWriter(label) && isExplicit(label)
  const concept = conceptOf(label)
  return (
    // "Child | 1" and "First name | Bob" below it.
    (isWriter(label) &&
      (isExplicit(label) ||
        !owner.names ||
        (concept !== undefined && owner.names.includes(concept)))) ||
    // A school has no date of birth, and "Job title" is the writer's.
    (concept !== undefined && !NO_DETAIL.has(concept) && !owner.has(concept))
  )
}

/** For each cell, whose detail it holds when that is not the writer. */
function ownersOf(row: Row): Array<FactOwner | undefined> {
  const { labels, values, headed, knowsWriter, known } = row
  const people = labels.map((_, at) => personIn(row, at))
  const named = people.findIndex(Boolean)
  if (named < 0) {
    // "Name | Relationship | Phone" is a list of relatives or contacts.
    const relation = labels.findIndex((label) =>
      RELATIONSHIP.test(normalizeLabel(label)),
    )
    if (
      !known.owner &&
      values[relation] &&
      !NO_RELATION.test(values[relation])
    ) {
      const owner = { name: RELATIVE, sure: true, has: everything }
      return labels.map(() => owner)
    }
    if (headed) return headedThings(row)
  }
  // "Name | Email | Spouse name | Phone": the first two are the writer's.
  let owner = headed && !knowsWriter(0) ? people[named] : known.owner
  let isPerson = owner?.has === everything
  return labels.map((label, at) => {
    // "Company | Job title | Manager name | Phone": where the writer works.
    if (at < named && WORKPLACE.has(conceptOf(label) ?? '')) return undefined
    if (people[at]) {
      owner = people[at]
      isPerson = true
    } else if (
      owner &&
      (owner === known.owner
        ? endsPart(owner, label)
        : isWriter(label) && isExplicit(label))
    ) {
      owner = undefined
      isPerson = false
    } else if (!headed && !isPerson && !owner?.section && !knowsWriter(at))
      owner = thingIn(label, values[at], known.isJob) ?? owner
    return owner
  })
}

/** "Office phone", which only a field with the same label asks for. */
const isOfficeDetail = (label: string) =>
  /^office\b/.test(normalizeLabel(label)) && companyDetail(conceptOf(label))

/**
 * The cells of one row as facts, each with the person or thing it is about,
 * and what the row says about the rows below it.
 */
export function ownedFacts(
  cells: ReadonlyArray<{ key: string; value: string; title?: true }>,
  headed: boolean,
  before: Known,
): { facts: OwnedFact[]; known: Known } {
  const labels = cells.map(({ key }) => key.replace(/[‘’]/g, "'"))
  const values = cells.map(({ value }) => value)
  const row = readRow(labels, values, headed, before, !!cells[0]?.title)
  const owners = ownersOf(row)
  const known = { ...writerIn(row, owners), ...before, owner: undefined }
  const facts = labels.map((key, at): OwnedFact => {
    const { value } = cells[at]
    const concept = conceptOf(key)
    if (concept && NO_DETAIL.has(concept)) return { key, value }
    if (aboutOf(key).people.length > 0) return { key, value, other: true }
    const owner = owners[at]
    if (owner && isPersonName(key) && asksUnknownPerson(key))
      return { key, value, other: true, sameLabel: true }
    // The office may as well be the one that the form goes to.
    if (!owner && isOfficeDetail(key) && !isWritersEmail(value, known))
      return { key, value, other: true, sameLabel: true }
    // "Social worker | bob@example.com" and "School | office@example.com".
    if (!owner?.has(concept) || owner.from === key)
      return { key, value, ...(mentionsOther(key) && { other: true }) }
    const owned = `${owner.name} ${key}`
    return {
      key: owned,
      value,
      ...(owner.sure &&
        !isWritersEmail(value, known, owner.called) && { other: true }),
      ...(isPlain(owned, true) && { sameLabel: true }),
    }
  })
  // "Child | 1", but not "Dependants | 1".
  const isTitle =
    cells.length === 1 &&
    isRowTitle(labels[0]) &&
    isOrdinal(labels[0], values[0])
  const last = isTitle ? personOf(labels[0], values[0]) : owners.at(-1)
  if (!last?.sure) return { facts, known }
  // "Spouse | First name: | Bob": now the spouse has a name.
  const own = labels.flatMap((label, at) =>
    owners[at] === last && isPersonName(label) && values[at]
      ? [{ concept: conceptOf(label) ?? 'name', value: values[at] }]
      : [],
  )
  const owner: FactOwner = {
    ...last,
    called: [
      ...(last.called ?? []),
      ...own.flatMap(({ value }) => nameWords(value)),
    ],
    names: [
      ...(last.names ?? []),
      ...own.flatMap(({ concept }) => (concept === 'name' ? NAMES : concept)),
    ],
  }
  return { facts, known: { ...known, owner } }
}

/** Words in a heading that do not say whom the rows below are about. */
const NEUTRAL =
  /\b(?:section|part|details?|information|info|data|particulars|form|of|the|an?|your|about|and|please|contact|personal|main|full|\d|[a-d])\b/g
const JOBS =
  /\b(?:employment|employers?|work (?:history|experience)|(?:career|job) history|berufserfahrung)\b/
const EARLIER = /\b(?:previous|former|past|earlier|last)\b/

/**
 * Whom the rows below a heading are about: somebody else, the writer again, or
 * undefined when it does not say so.
 */
export function sectionAbout(
  heading: string,
): FactOwner | 'writer' | undefined {
  const text = subjectText(heading)
  const section = { name: ownerOf(heading), sure: true, section: true } as const
  if (JOBS.test(text)) {
    const has = (concept: Concept | undefined) =>
      companyOrName(concept) ||
      (EARLIER.test(text) && concept === 'organization')
    return { ...section, name: 'previous employer', has }
  }
  if (thingIn(heading, 'Somewhere')?.sure)
    return { ...section, has: companyOrName }
  const rest = text.replace(NEUTRAL, ' ').replace(/\s+/g, ' ').trim()
  if (namesPerson(heading) ? isRowTitle(heading) : asksUnknownPerson(rest))
    return { ...section, has: everything }
  return !rest || isWriter(rest) ? 'writer' : undefined
}
