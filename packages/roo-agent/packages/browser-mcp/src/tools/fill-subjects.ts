/**
 * Whom a form field or a fact is about. "Father's name", "Phone" in a section
 * "Emergency contact" and `referees 2.email` are not about the person filling
 * the form, so that person's own details must not go there, and theirs must
 * not end up in the own fields.
 */

import {
  type Concept,
  conceptFromText,
  isCompanyDetail,
  normalizeLabel,
} from './fill-concepts'

/** One person or thing, with every name it may go by: a "spouse" may be the "wife". */
type Subject = readonly string[]

export interface About {
  /** Nobody else when empty. "Parent or guardian" is one subject, either will do. */
  people: Subject[]
  /** "School name", "Previous address": other things than the own ones. */
  things: Subject[]
  /** Which one of several: "Referee 2" -> 2, "Second referee" -> 2. */
  number?: number
  /** A number at the end ("Referee phone 2"): of the phone or of the referee. */
  endNumber?: number
  /** Nothing but the subject is named: "Emergency contact". */
  bare: boolean
}

/** Roles whose word also names a form the person fills in: "Partner registration". */
const OWN_FORM =
  '(?! (?:forms?|sign ?up|register|registration|application|portal|request|enquiry|inquiry|program|programme|account|login|onboarding)\\b)'

export const COMPANY = 'company'

/** [words, names]. Longer words first; German and French as in the field names. */
const PEOPLE: ReadonlyArray<readonly [string, ...string[]]> = [
  ['(?:father|mother|parents?|brother|sister|son|daughter) in law', 'in-law'],
  [
    'grand ?(?:fathers?|mothers?|parents?|pa|ma)|grossmutter|grossvater',
    'grandparent',
  ],
  ['(?:step|foster) ?fathers?|stiefvaters?', 'stepfather'],
  ['(?:step|foster) ?mothers?|stiefmutter', 'stepmother'],
  ['fathers?|dads?|vaters?|pere', 'father'],
  ['mothers?|mums?|moms?|mutter|mere', 'mother'],
  [`(?:parents?|eltern|elternteils?)${OWN_FORM}`, 'parent'],
  [
    `(?:guardians?|erziehungsberechtigter?n?|vormunde?s?|tuteurs?)${OWN_FORM}`,
    'guardian',
  ],
  ['wife|wifes|wives|ehefrau|epouse', 'wife'],
  ['husbands?|ehemann(?:e?s)?|epoux', 'husband'],
  [
    `(?:spouses?|partners?|ehepartners?|ehegatten?|ehegattin|lebenspartner(?:in|s)?|conjointe?|fiancee?)${OWN_FORM}`,
    'spouse',
    'wife',
    'husband',
  ],
  [
    'child|childs|children|childrens|kids?|bab(?:y|ys|ies)|infants?|kinde?s|kinder|enfants?|(?<=^|name |nachname |geburtsdatum |ihr |das )kind',
    'child',
  ],
  ['sons?|sohn(?:e?s)?', 'son'],
  ['daughters?|tochter', 'daughter'],
  ['brothers?|bruders?', 'brother'],
  ['sisters?|schwester', 'sister'],
  ['siblings?|geschwister', 'sibling'],
  ['next of kin|kin|nok', 'kin'],
  [
    'emergency(?: contacts?)?|notfall(?:kontakt(?:e?s)?|kontakte|nummer|telefon)?|urgence',
    'emergency',
  ],
  [
    `(?:referees?|references?|recommenders?|referenz(?:en|person)?)${OWN_FORM}`,
    'referee',
  ],
  [`(?:referrers?|referred|referrals?)${OWN_FORM}`, 'referrer'],
  [`(?:managers?|bosse?s?|vorgesetzten?r?)${OWN_FORM}`, 'manager'],
  ['supervisors?', 'supervisor'],
  [`(?:colleagues?|co ?workers?)${OWN_FORM}`, 'colleague'],
  [`(?:landlords?|landlady|vermieters?)${OWN_FORM}`, 'landlord'],
  ['room ?mates?|house ?mates?|flat ?mates?', 'roommate'],
  ['neighbou?rs?|nachbarn?', 'neighbour'],
  ['beneficiar(?:y|ys|ies)', 'beneficiary'],
  ['nominees?', 'nominee'],
  [`(?:guarantors?|co ?signers?)${OWN_FORM}`, 'guarantor'],
  ['(?:co|joint|second|2nd) ?applicants?|co ?borrowers?', 'co-applicant'],
  [
    '(?:applicants?|passengers?|travell?ers?|guests?|attendees?|participants?|players?)(?= [2-9]\\b)',
    'companion',
  ],
  [`sponsors?${OWN_FORM}`, 'sponsor'],
  ['depend[ae]nts?|angehorige[rn]?', 'dependant'],
  ['relatives?|verwandte[rn]?', 'relative'],
  [`(?:friends?|freund(?:e?s|in)?)${OWN_FORM}`, 'friend'],
  ['witness|witness(?:s|es)|zeugen?|zeugin', 'witness'],
  [
    `(?:doctors?|physicians?|gps?|(?:haus)?arzt(?:e?s)?|(?:haus)?arztin)${OWN_FORM}`,
    'doctor',
  ],
  [`dentists?${OWN_FORM}`, 'dentist'],
  [`(?:teachers?|lehrers?|lehrerin)${OWN_FORM}`, 'teacher'],
  [`(?:lawyers?|attorneys?|solicitors?)${OWN_FORM}`, 'lawyer'],
  [`accountants?${OWN_FORM}`, 'accountant'],
  [`(?<!user )agents?${OWN_FORM}`, 'agent'],
  ['pets?|dogs?|haustiere?s?', 'pet'],
  // Only for a detail of the company ("Company phone"), see counts().
  [
    'compan(?:y|ys|ies)|organi[sz]ations?|employers?|firma|(?:business|firm|corporate)(?= (?:website|web site|url|home ?page)\\b)',
    COMPANY,
  ],
]

const THINGS: ReadonlyArray<readonly [string, ...string[]]> = [
  [`(?:schools?|schule)${OWN_FORM}`, 'school'],
  [`(?:university|universities|colleges?)${OWN_FORM}`, 'university'],
  [
    `(?:events?|projects?|products?|files?|hotels?|banks?|courses?|departments?|teams?|clubs?|shops?|stores?|brands?|insurance)${OWN_FORM}`,
    '',
  ],
  ['maiden|birth|previous|former', ''],
]

const SOURCES = [...PEOPLE, ...THINGS]
const SUBJECT = new RegExp(
  `(?<![a-z0-9])(?:${SOURCES.map(([words]) => `(${words})`).join('|')})(?![a-z0-9])`,
  'g',
)

/** Words that say nothing more than the subject itself: "Your emergency contact details". */
const FILLER =
  /\b(?:contacts?|persons?|people|details?|information|info|data|next|of|the|an?|your|my|our|or|and|legal|in|case|who|is|are|s|no|number|\d)\b/g

const ORDINAL: Readonly<Record<string, number>> = {
  '1st': 1,
  first: 1,
  primary: 1,
  '2nd': 2,
  second: 2,
  secondary: 2,
  alternate: 2,
  alternative: 2,
  '3rd': 3,
  third: 3,
}

function subjectText(raw: string): string {
  return normalizeLabel(
    raw
      .replace(/['’`´]s\b/gi, '')
      .replace(/\((?:s|en|es|r|n|in)\)/gi, '')
      .replace(/[/|]/g, ' or '),
  )
    .replace(/ß/g, 'ss')
    .replace(/([a-z])(\d)/g, '$1 $2')
}

/**
 * Whether the thing at [start, end) is what the detail belongs to: "School
 * phone", "City of birth", but not "Email for project updates".
 */
function owns(text: string, start: number, end: number, detail: string) {
  const [before, after] = [text.slice(0, start), text.slice(end)]
  return (
    after.replace(/^ (?:or|and) [a-z]+(?= )/, '').startsWith(` ${detail}`) ||
    before
      .replace(/(?<= )(?:the|an?|your|this|my) $/, '')
      .endsWith(
        `${detail} ${text.startsWith('birth', start) && before.endsWith(' at ') ? 'at' : 'of'} `,
      )
  )
}

/** Whether a word in a label that asks for `phrase` names another subject. */
function counts(
  text: string,
  start: number,
  word: string,
  mustOwn: boolean,
  asked: { concept: Concept; phrase: string },
): boolean {
  // "date of birth" is about nobody else; "city of birth" is another city.
  if (` ${asked.phrase} `.includes(` ${word} `)) return false
  if (word === 'birth') {
    if (asked.concept === 'sex') return false
  } else if (word === 'previous' || word === 'former') {
    if (/\b(?:current|present)\b/.test(text)) return false
  } else if (mustOwn && asked.concept === 'organization') return false
  return !mustOwn || owns(text, start, start + word.length, asked.phrase)
}

/** "Referee 2" and "Second referee" are both number 2. */
function numberBeside(
  text: string,
  start: number,
  end: number,
): number | undefined {
  const after =
    /^(?: (?:contacts?|persons?|details|information|info|number|no|nr))* (\d)(?! (?:years?|months?|hours?)\b)(?!\d)/.exec(
      text.slice(end),
    )
  if (after) return Number(after[1])
  const before = /(?:^| )([a-z0-9]+) $/.exec(text.slice(0, start))
  return ORDINAL[before?.[1] ?? '']
}

const cache = new Map<string, About>()

/**
 * Whom a label, a field name or a heading is about. In a data key ("path")
 * every level counts: all of `project.owner.email` belongs to the project.
 */
export function aboutOf(raw: string, path = false): About {
  const cacheKey = `${path}|${raw}`
  const known = cache.get(cacheKey)
  if (known) return known
  const text = subjectText(raw)
  const phrase = conceptFromText(raw)
  const people: Subject[] = []
  const things: Subject[] = []
  let number: number | undefined
  let end = -1
  for (const match of text.matchAll(SUBJECT)) {
    const start = match.index
    const word = match[0]
    const index = match.slice(1).findIndex((group) => group !== undefined)
    const isThing = index >= PEOPLE.length
    const names = SOURCES[index].slice(1)
    if (phrase && names[0] === COMPANY && !isCompanyDetail(phrase.concept))
      continue
    if (phrase && !counts(text, start, word, isThing && !path, phrase)) continue
    const subject = names[0] ? names : [word.replace(/s$/, '')]
    const list = isThing ? things : people
    const either =
      end >= 0 &&
      /^ or (?:(?:legal|other|the|an?|your|next of) )*$/.test(
        text.slice(end, start),
      )
    if (list.length > 0 && either) {
      list[list.length - 1] = [...list[list.length - 1], ...subject]
    } else if (!list.some((item) => overlaps(item, subject))) {
      list.push(subject)
    }
    end = start + word.length
    number ??= numberBeside(text, start, end)
  }
  // "Parent 1 (father)": the closer word counts.
  const exact = people.filter((item) => item.join() !== 'parent')
  const about: About = {
    people: exact.length > 0 ? exact : people,
    things,
    bare:
      people.length + things.length > 0 &&
      text.replace(SUBJECT, ' ').replace(FILLER, ' ').trim() === '',
  }
  if (number !== undefined) about.number = number
  const last = /(?:name|phone|telephone|tel|mobile|email|mail) (\d)$/.exec(text)
  if (last && people.length > 0) about.endNumber = Number(last[1])
  if (cache.size > 5000) cache.clear()
  cache.set(cacheKey, about)
  return about
}

export function overlaps(a: Subject, b: Subject): boolean {
  return a.some((name) => b.includes(name))
}

/** Roles that any person can have, so a label naming the person is closer. */
const ROLES = ['parent', 'emergency', 'kin', 'relative', 'dependant']

interface FieldTexts {
  label: string
  name: string
  htmlId: string
  section: string
}

/** Whether the section is only headed "Company details", "Your employer". */
export function isCompany(field: Pick<FieldTexts, 'section'>): boolean {
  return (
    conceptFromText(field.section)?.concept === 'organization' &&
    subjectText(field.section)
      .replace(
        /\b(?:compan(?:y|ys|ies)|organi[sz]ations?|employers?|firma|name|current|or)\b/g,
        ' ',
      )
      .replace(FILLER, ' ')
      .trim() === ''
  )
}

export interface FieldAbout extends About {
  /** The number came from the field's name or id, which may count from 0. */
  coded?: boolean
}

/** Whom a field is about: its label, else its name or id, and its section. */
export function fieldAbout(field: FieldTexts): FieldAbout {
  const label = aboutOf(field.label)
  const codes = [field.name, field.htmlId].map((text) => aboutOf(text))
  const code = codes.find((item) => item.people.length > 0)
  const own = label.people.length > 0 ? label : code
  const section = aboutOf(field.section)
  const asked = conceptFromText(field.label)?.concept
  const people = [...(own?.people ?? [])]
  for (const subject of section.people) {
    if (people.length > 0 && subject.every((name) => ROLES.includes(name)))
      continue
    if (!people.some((item) => overlaps(item, subject))) people.push(subject)
  }
  if (
    people.length === 0 &&
    asked &&
    isCompanyDetail(asked) &&
    isCompany(field)
  )
    people.push([COMPANY])
  // Things: only when the label says so, or the section or name says nothing
  // else ("School details", "event_name"). A whole form may be headed
  // "School application".
  const labelled = conceptFromText(field.label)
  const things =
    label.things.length > 0
      ? label.things
      : section.bare
        ? section.things
        : labelled?.exact && labelled.phrase === 'name'
          ? (codes.find((item) => item.things.length > 0)?.things ?? [])
          : []
  const spoken = label.number ?? section.number
  const number = spoken ?? code?.number ?? label.endNumber ?? code?.endNumber
  return {
    people,
    things,
    bare: label.bare,
    ...(number !== undefined && { number }),
    ...(spoken === undefined &&
      number !== undefined &&
      number !== label.endNumber && { coded: true }),
  }
}

/**
 * Whom each field of a form is about. Fields that repeat without a number
 * ("Name", "Phone", "Name", "Phone" for two referees) count as first, second.
 */
export function fieldsAbout(
  fields: ReadonlyArray<FieldTexts & { id: string }>,
): Map<string, FieldAbout> {
  const all = fields.map(fieldAbout)
  const who = (about: About) => about.people.map((item) => item[0]).join('+')
  const fromZero = new Set(
    all.filter((item) => item.coded && item.number === 0).map(who),
  )
  const seen = new Map<string, number>()
  return new Map(
    fields.map((field, index) => {
      const about = all[index]
      if (about.people.length === 0) return [field.id, about]
      if (about.number !== undefined) {
        const shift = about.coded && fromZero.has(who(about)) ? 1 : 0
        return [field.id, { ...about, number: about.number + shift }]
      }
      const key = `${who(about)}|${field.section}|${field.label}`
      const count = (seen.get(key) ?? 0) + 1
      seen.set(key, count)
      return [field.id, count > 1 ? { ...about, number: count } : about]
    }),
  )
}

const covers = (a: readonly Subject[], b: readonly Subject[]) =>
  a.every((item) => b.some((other) => overlaps(item, other)))
const same = (a: readonly Subject[], b: readonly Subject[]) =>
  covers(a, b) && covers(b, a)

/** Whether a fact is about the same person and thing as a field. */
export function sameSubject(
  field: About,
  fact: About,
  /** False for a field that asks for no known detail: then only people count. */
  withThings: boolean,
): boolean {
  if (!same(field.people, fact.people)) return false
  if (withThings && !same(field.things, fact.things)) return false
  if (field.people.length + field.things.length === 0) return true
  const factNumber = fact.number ?? fact.endNumber
  return (field.number ?? 1) === (factNumber ?? 1)
}

/** Whether a value can be somebody's name: no number, address, yes/no or role. */
export function isNameLike(value: string): boolean {
  return (
    /^[^\d@,;:/]{2,80}$/.test(value.trim()) &&
    !/^(?:yes|no|true|false|none|n\.a\.|ja|nein|oui|non)$/i.test(
      value.trim(),
    ) &&
    aboutOf(value).people.length === 0
  )
}
