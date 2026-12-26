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

/** What a form asks about the next of kin (NOK). */
const NOK_DETAIL =
  'contacts?|names?|full name|phone|telephone|mobile|e ?mail|address|relationship|details'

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
  ['mothers?(?! tongue)|mums?|moms?|mutter|mere', 'mother'],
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
  // NOK is also a currency: "Amount (NOK)".
  [
    `next of kin|kin|^nok$|nok(?= (?:${NOK_DETAIL})\\b)|(?<=\\b(?:${NOK_DETAIL}) (?:of )?)nok`,
    'kin',
  ],
  [
    // "Emergency nurse" is a job.
    'emergency(?: contacts?)?(?! (?:nurses?|doctors?|physicians?|medicine|medics?|managers?|management|services?|departments?|rooms?|response|responders?|planners?|planning)\\b)|notfall(?:kontakt(?:e?s)?|kontakte|nummer|telefon)?|urgence',
    'emergency',
  ],
  [
    `(?:referees?|(?<!for )references?|recommenders?|referenz(?:en|person)?)${OWN_FORM}`,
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
    `(?:doctors?|physicians?|gp|(?:haus)?arzt(?:e?s)?|(?:haus)?arztin)${OWN_FORM}`,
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

const HAS_NOK_DETAIL = new RegExp(`\\b(?:${NOK_DETAIL})\\b`)

/** "Mother and father", "parent or legal guardian": one goes with the other. */
const JOINED =
  /^ (?:and|or|und|oder) (?:(?:legal|other|the|an?|your|next of) )*$/

/** "Details of your partner": a heading asks for details like a label does. */
function sectionPhrase(text: string): { phrase: string } | undefined {
  const phrase = /\b(?:details|information|info|data)\b/.exec(text)?.[0]
  return phrase ? { phrase } : undefined
}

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

const PLURAL_ENDING = /\((?:s|en|es|r|n|in)\)/gi

/** A text as compared here: small letters, no possessives, no signs. */
export function subjectText(raw: string): string {
  return normalizeLabel(
    raw
      .replace(/['’`´]s\b/gi, '')
      .replace(PLURAL_ENDING, '')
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

/** Every word for another person, for reading texts. */
export const ROLE_WORDS = PEOPLE.filter(([, name]) => name !== COMPANY)
  .map(([words]) => words)
  .join('|')
const ROLE = new RegExp(`(?<![a-z0-9])(?:${ROLE_WORDS})(?![a-z0-9])`)

/** Details nobody has of their own: "Message to your landlord". */
export const NO_DETAIL: ReadonlySet<Concept> = new Set([
  'message',
  'amount',
  'currency',
  'invoice-number',
  'invoice-date',
  'due-date',
  'po-number',
])

/** "Name of your current line manager": words that only belong to the role. */
const BESIDE_ROLE =
  / (?:(?:the|an?|your|my|this|his|her|their|both|ihre[rs]?|line|direct|hiring|project|account|office|current|present|new|old|former|previous|last|first|second|third|1st|2nd|3rd|primary|secondary|main|alternate|alternative|other|another|legal|closest|nearest|local|family|biological|adoptive|personal|professional|academic|class|head|senior|general|next|designated|nominated|preferred|minor|youngest|oldest|eldest|\d) )+$/

/**
 * Whether a label that asks for `detail` asks for the one of the person at
 * [start, end): "Father's phone" and "Phone of your father" do, "Phone our
 * agent can call" and "Your name and your partner's name" do not.
 */
function asksFor(
  text: string,
  start: number,
  end: number,
  asked: Asked | undefined,
): boolean {
  const before = text.slice(0, start)
  const after = text.slice(end)
  // "Father of two" is somebody who fills in the form.
  if (/^ of (?:two|three|four|five|six|\d)\b/.test(after)) return false
  if (!asked) return true
  // "Applicant / agent name": either of them fills in the form.
  if (
    asked.concept &&
    /(?<!\b(?:co|joint|second|2nd) )\bapplicants? (?:or|and) $/.test(before)
  )
    return false
  const first = ` ${before}`.indexOf(` ${asked.phrase} `)
  if (first < 0) {
    // The person comes first. "If you are a parent, your name" is no parent's.
    const next = `${after} `.indexOf(` ${asked.phrase} `)
    return (
      next < 0 ||
      !(
        /(?:^| )(?:your|my)(?: own)?$/.test(after.slice(0, next)) ||
        /^(?:your|my) /.test(asked.phrase)
      )
    )
  }
  const between = ` ${before.slice(first + asked.phrase.length)}`
    .replace(BESIDE_ROLE, ' ')
    .replace(/ in case of $/, ' in ')
    .trim()
  if (
    /(?:^| )(?:where|which)$/.test(between) &&
    /^ (?:lives?|works?|stays?|goes|attends?|is|are|was|were|can be)\b/.test(
      after,
    )
  )
    return true
  if (
    /^ (?:will|can|may|would|should|must|is|are|has|have)\b(?! be (?:reached|contacted))/.test(
      after,
    ) ||
    /^ (?:uses?|calls?|knows?|records?|purposes?|situations?|reasons?|only)\b/.test(
      after,
    )
  )
    return false
  if (/^(?:in|on)?$/.test(between)) return true
  if (/\b(?:completing|filling|signing|submitting|applying)\b/.test(between))
    return false
  if (/(?:^| )(?<!be )used by$/.test(between)) return true
  if (/(?:^| )(?:of|of our|des|der|du|de|von|vom)$/.test(between)) return true
  // "Name of the person we should call in an emergency".
  const word = text.slice(start, end)
  if (
    word.startsWith('emergency') &&
    /\b(?:persons?|someone|somebody|who|whom|(?<!(?:to|can|may|will|should) )contact)\b/.test(
      between,
    )
  )
    return true
  return (
    /(?:^| )(?:for|about|reach|contact|call)$/.test(between) &&
    !/^ to\b/.test(after) &&
    !(asked.concept && NO_DETAIL.has(asked.concept))
  )
}

/** Whether a text names somebody and nothing else but `asked`. */
function namesOnly(text: string, asked = ''): boolean {
  const rest = text
    .replace(asked, ' ')
    .replace(SUBJECT, ' ')
    .replace(FILLER, ' ')
  return (
    ROLE.test(text) &&
    rest.trim() === '' &&
    !/^(?:or|and|no|not|our)\b/.test(text)
  )
}

/**
 * "Name (parent)" and "Full name as on the passport, parent": what stands in
 * brackets or behind the last comma, when it names a person.
 */
function splitAsides(raw: string): { main: string; asides: string[] } {
  const asides: string[] = []
  const main = raw
    .replace(PLURAL_ENDING, '')
    .replace(/[(（]([^()（）]*)[)）]/g, (whole, inner: string) => {
      if (!ROLE.test(subjectText(inner))) return whole
      asides.push(inner)
      return ' '
    })
    .replace(/(?<=\S)(?:\s*[,:;]|\s*[–—]|\s-)\s+([^,:;–—]+)$/, (whole, end) => {
      if (!namesOnly(subjectText(end))) return whole
      asides.push(end)
      return ' '
    })
  return { main, asides }
}

type Asked = { concept?: Concept; phrase: string }

/** Adds everybody and everything that `text` is about to `found`. */
function collect(
  text: string,
  found: Pick<About, 'people' | 'things' | 'number'>,
  /** The known detail of the whole label, if there is one. */
  phrase: ReturnType<typeof conceptFromText>,
  /** What the text asks for of a person. */
  asked: Asked | undefined,
  path: boolean,
): void {
  let end = -1
  for (const match of text.matchAll(SUBJECT)) {
    const start = match.index
    const word = match[0]
    const index = match.slice(1).findIndex((group) => group !== undefined)
    const isThing = index >= PEOPLE.length
    const names = SOURCES[index].slice(1)
    const list = isThing ? found.things : found.people
    const isCompanyName = names[0] === COMPANY
    if (phrase && isCompanyName && !isCompanyDetail(phrase.concept)) continue
    const link = end < 0 ? '' : text.slice(end, start)
    // "Name of your child's teacher", "Name of your child's school".
    const theirs = found.people.length > 0 && link === ' '
    if (
      phrase &&
      !counts(text, start, word, isThing && !path && !theirs, phrase)
    )
      continue
    if (
      !isThing &&
      !isCompanyName &&
      !theirs &&
      !(list.length > 0 && JOINED.test(link)) &&
      !asksFor(text, start, start + word.length, asked)
    )
      continue
    const subject = names[0] ? names : [word.replace(/s$/, '')]
    if (list.length > 0 && JOINED.test(link) && link.startsWith(' or ')) {
      list[list.length - 1] = [...list[list.length - 1], ...subject]
    } else if (!list.some((item) => overlaps(item, subject))) {
      list.push(subject)
    }
    end = start + word.length
    found.number ??= numberBeside(text, start, end)
  }
}

/** "How can our agent reach you?" asks the person filling the form. */
const REACH_YOU = /^(?!.*\bwho\b).*\b(?:reach|call|contact) you\b/

const cache = new Map<string, About>()

/**
 * Whom a label, a field name or a heading is about. In a data key ("path")
 * every level counts: all of `project.owner.email` belongs to the project.
 */
export function aboutOf(raw: string, path = false): About {
  const cacheKey = `${path}|${raw}`
  const known = cache.get(cacheKey)
  if (known) return known
  const phrase = conceptFromText(raw)
  const found: Pick<About, 'people' | 'things' | 'number'> = {
    people: [],
    things: [],
  }
  const { main, asides } = splitAsides(raw)
  const mainText = subjectText(main)
  collect(mainText, found, phrase, phrase ?? sectionPhrase(mainText), path)
  // "Name (parent)" asks a parent; "Your name (parent or guardian)" and
  // "Phone (our agent will call you)" ask the person filling the form.
  const mine = found.people.length === 0 && /\b(?:your|my)\b/.test(mainText)
  for (const inner of mine ? [] : asides.map(subjectText)) {
    if (!namesOnly(inner, phrase?.phrase)) continue
    if (inner === 'nok' && !HAS_NOK_DETAIL.test(mainText)) continue
    collect(inner, found, phrase, undefined, path)
  }
  if (!phrase && REACH_YOU.test(mainText)) found.people = []
  const { people, things, number } = found
  const text = subjectText(raw)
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

const EXPERT =
  '(?:agents?|doctors?|physicians?|dentists?|teachers?|lawyers?|attorneys?|solicitors?|accountants?)'
const CONTACTED = `(?:${EXPERT}|landlords?|landlady|managers?|sponsors?)`
const DETAIL_WORD =
  '(?:details?|information|info|data|names?|phones?|emails?|address|numbers?|persons?|contacts?)'
/** "real estate" in "a real estate agent", but not "name of a". */
const ADJECTIVES = `(?:(?!(?:your|my|his|her|their|of|for|from|at|to|with|and|or|${DETAIL_WORD})\\b)[a-z]+ ){0,3}?`
const NO_DETAILS = `(?!.*\\b${DETAIL_WORD}\\b)`
const MEETING =
  '(?:appointment|meeting|call|call back|callback|visit|viewing|tour|consultation|session|chat|demo|lesson|interview)'
/**
 * Headings that mention a role but ask the person filling the form: "Become
 * a partner", "Find an agent", "Pet insurance", "Your manager will see this".
 */
const MENTIONS_ROLE = new RegExp(
  [
    `^(?:become|be|(?:join|register|apply|sign up|work|volunteer|serve|train)(?: us)? as) (?:[a-z]+ ){0,3}?${ROLE.source}`,
    `^(?:find|ask|hire|meet|message|(?:talk|speak) (?:to|with)) (?:(?:an?|the|our|one of our) )?(?:(?!your|my)[a-z]+ )?${EXPERT}\\b`,
    // "Contact a doctor" is a request, "Contact the doctor's details" is not.
    `^(?:contact|book|call|email|see|get|request|(?:chat|connect|consult) with|get in touch with) (?:an?|the|our|one of our) ${ADJECTIVES}${CONTACTED}(?![a-z])${NO_DETAILS}`,
    `^(?:(?:contact|message) (?:agents?|landlords?|landlady)|(?:book|request) ${EXPERT})$`,
    // Whoever fills this in wants to meet the doctor.
    `^(?:schedule|book|arrange|make|request|set up) (?:an?|the|your) ${ADJECTIVES}${MEETING} (?:with|from) (?:(?:an?|the|our|your|one of our) )?${ADJECTIVES}${CONTACTED}(?![a-z])${NO_DETAILS}`,
    `^${EXPERT} (?:appointments?|consultations?)$`,
    '^(?:pets?|dogs?|kids?) (?:insurance|clubs?)\\b|^(?:pets?|dogs?) adoption\\b',
    `${ROLE.source} (?:will|can|may) (?:see|read|review|check) (?:this|it|your|the)\\b`,
  ].join('|'),
)
const NOBODY: About = { people: [], things: [], bare: false }

/** Whom a section is about, by its heading. */
const headingAbout = (heading: string): About =>
  // "Contact: agent" says who the contact is.
  !/^\s*contact\s*:/i.test(heading) && MENTIONS_ROLE.test(subjectText(heading))
    ? NOBODY
    : aboutOf(heading)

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
  // "Your name" in a box called "parent_name": the parent fills the form.
  const mine = /^\s*(?:your|my)\s/i.test(field.label)
  const own = label.people.length > 0 || mine ? label : code
  const section = headingAbout(field.section)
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
  const number =
    spoken ??
    (mine ? undefined : code?.number) ??
    label.endNumber ??
    (mine ? undefined : code?.endNumber)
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
