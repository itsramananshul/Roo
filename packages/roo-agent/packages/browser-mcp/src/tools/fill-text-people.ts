/**
 * Whose details a line of free text holds. A CV may name the job of its
 * owner ("Project Manager") with the same words that announce somebody else
 * ("Manager: Grace Hopper, grace@example.com"), so a role only takes over a
 * part or an address when the text ties the two together.
 */

import { aboutOf, COMPANY, ROLE_WORDS, subjectText } from './fill-subjects'

export const KEY_VALUE_LINE =
  /^\s*([A-Za-z][A-Za-z0-9 .'&/()#_-]{0,48}?)\s*[:：|\t]\s*(.+?)\s*$/
export const NAME_LINE = /^[A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’.-]*){1,3}$/
const NAME_LABEL = /^(?:full |first |your )?name\s*[:|\t]\s*(.*)$/i

/** Roles that are as often the job (or an interest) of the writer. */
const JOB =
  '(?:managers?|bosse?s?|vorgesetzten?r?|supervisors?|colleagues?|co ?workers?|partners?|agents?|teachers?|lehrer(?:in|s)?|doctors?|physicians?|gp|arzt|arztin|dentists?|lawyers?|attorneys?|solicitors?|accountants?|landlords?|landlady|vermieters?|sponsors?|pets?|dogs?|haustiere?)'
const HAS_JOB = new RegExp(`\\b${JOB}\\b`)
/** Whether a text names a role that may be the writer's own job. */
export const hasJob = (text: string) => HAS_JOB.test(subjectText(text))
/** Roles that say by themselves that a line is about somebody else. */
const RELATIVE =
  '(?:father|mother|husband|wife|spouse|brother|sister|son|daughter)'
const CONTACT_ROLE =
  '(?:emergency contact|in (?:case of|an) emergency|next of kin|referee|notfallkontakt)'
const STARTS_WITH_OTHER = new RegExp(`^(?:${CONTACT_ROLE}|${RELATIVE})\\b`)
const STARTS_WITH_CONTACT = new RegExp(`^${CONTACT_ROLE}\\b`)
/** "Emergency contact name" -> "emergency contact". */
export function contactRole(label: string): string | undefined {
  return STARTS_WITH_CONTACT.exec(subjectText(label))?.[0]
}
const ROLE = `(?:${ROLE_WORDS})`
const MY = '(?:my|our|your|his|her|their)'
const MY_ROLE = new RegExp(`\\b${MY} (?:[a-z]+ ){0,2}?${ROLE}(?![a-z0-9])`)
/** "Reported to manager Grace Hopper": a role in a sentence, then a name. */
const NAMED_ROLE = new RegExp(
  `\\p{Ll} ${JOB} \\p{Lu}\\p{Ll}+ \\p{Lu}\\p{Ll}+`,
  'u',
)
/** A role with at most the name of a detail behind it, at the end of a text. */
const ENDS_WITH_ROLE = new RegExp(
  `(?<![a-z0-9])${ROLE}(?: or ${ROLE})*((?: (?:contacts?|person|details|information|name|work|home|private|mobile|cell|phone|telephone|telefon|tel|fax|e|mail|email|address|website|linkedin|number|no|is|at|on|\\d))*)$`,
)

const GREETING = /^(?:dear|hi|hello|hey|to|i|we|as)\b/
const PREPOSITION = /(?:^| )(?:with|to|as|by)(?: (?:an?|the|my|our))? $/

/** Whether the only roles in a text are ones that may be the writer's job. */
function onlyJobs(text: string): boolean {
  return (
    HAS_JOB.test(text) &&
    aboutOf(text.replace(new RegExp(HAS_JOB, 'g'), ' ')).people.length === 0
  )
}

/** Headings that end a part about other people, next to "Anything:" and capitals. */
const NEW_PART =
  /^(?:about me|personal|applicant|my|contact|education|experience|employment|work|career|skills|languages|projects|interests|hobbies|profile|summary|publications|awards|certificates|certifications|training|address|notes)\b/i

/** The first line of a text and the first one that says "Name: ...". */
interface TextStart {
  first: number
  nameLabel: number
}

/** Whether a heading opens a part about somebody else. */
function opensPart(
  lines: readonly string[],
  index: number,
  { first, nameLabel }: TextStart,
): boolean {
  const line = lines[index]
  const title = line.replace(/\s*:$/, '')
  const colon = title !== line
  const about = aboutOf(title)
  const text = subjectText(title)
  if (about.people.length === 0 || GREETING.test(text)) return false
  if (/^[-–—•·*]/.test(line) || (!colon && text.startsWith('the ')))
    return false
  if (!about.bare) {
    const role = text.search(new RegExp(`(?<![a-z0-9])${ROLE}(?![a-z0-9])`))
    if (!colon || PREPOSITION.test(text.slice(0, role))) return false
  }
  let after = index + 1
  while (after < lines.length && !lines[after]) after += 1
  const next = lines[after]
  if (!next) return false
  const detailed =
    /^(?:my|our|your) /.test(text) ||
    / (?:contacts?|details|information|info|data)(?: (?:details|information|info|person|\d))*$/.test(
      text,
    )
  if (detailed) return true
  // The line right under the name at the top of a CV is the writer's title.
  const underName = index === first + 1 && NAME_LINE.test(lines[first])
  if (
    underName &&
    !colon &&
    !/\b(?:emergency|notfall\w*|kin|referees|references)\b/.test(text)
  )
    return false
  if (!onlyJobs(text)) return true
  // "Manager" opens a part when another name than the writer's follows.
  const own =
    (nameLabel >= 0 && nameLabel < index
      ? NAME_LABEL.exec(lines[nameLabel])?.[1]
      : undefined) ??
    (NAME_LINE.test(lines[first]) && first < index ? lines[first] : undefined)
  const named =
    NAME_LABEL.exec(next)?.[1] ??
    (colon && new RegExp(`^${JOB}$`).test(text) && NAME_LINE.test(next)
      ? next
      : undefined)
  return own !== undefined && named !== undefined && named !== own
}

/**
 * The heading each line stands under when that is another person's part of
 * the text ("Emergency contact", "Referees"). Such a part ends at an empty
 * line or a new heading; a list of referees only at a new heading.
 */
export function otherPeopleParts(
  lines: readonly string[],
  /** Whether a line is a field of a table that nobody filled in. */
  isEmptyField: (index: number) => boolean = () => false,
): ReadonlyArray<string | undefined> {
  const start: TextStart = {
    first: lines.findIndex(Boolean),
    nameLabel: lines.findIndex((line) => NAME_LABEL.exec(line)?.[1]),
  }
  let part: { title: string; list: boolean; filled: boolean } | undefined
  return lines.map((line, index) => {
    if (!line) {
      if (part?.filled && !part.list) part = undefined
      return undefined
    }
    // Some documents are one endless line; that is no heading.
    const title = line.length > 200 ? line : line.replace(/\s*:$/, '')
    const heading =
      title.length <= 60 && !/@/.test(title) && !KEY_VALUE_LINE.test(line)
    if (heading && !isEmptyField(index) && opensPart(lines, index, start)) {
      const list =
        aboutOf(title).number === undefined &&
        /\b(?:referees|references)\b/i.test(title)
      part = { title, list, filled: false }
      return title
    }
    if (
      heading &&
      (title !== line ||
        NEW_PART.test(title) ||
        /^[A-Z][A-Z &]{3,}$/.test(title))
    ) {
      part = undefined
    }
    if (part) part.filled = true
    return part?.title
  })
}

const CONTACT_DETAIL =
  /[^\s,;|<>()]+@[^\s,;|<>()]+|\bhttps?:\/\/\S+|\bwww\.\S+|(?:\+|\b)\d[\d\s().-]{6,}\d\b/g
/** The end of a sentence, but not of "Dr." or an initial. */
const SENTENCE_END =
  /(?<!\b(?:Dr|Mr|Mrs|Ms|Prof|St|Tel|Mob|No|Nr|Fr|Hr|\p{Lu}))[.!?]\s+(?=\p{Lu})/u
/** How far back a line is read; some documents are one endless line. */
const CONTEXT = 400
const CELL_END = /[|•·\t\v]/
const CLAUSE_END = /[,;]|\s[-–—]\s/

/** Whether the words right before a detail give it to somebody else. */
function givesAway(raw: string, firstLine: boolean): boolean {
  const { people } = aboutOf(raw)
  if (people.length === 0) return false
  if (people.every((item) => item.includes(COMPANY))) return true
  const text = subjectText(raw)
  if (MY_ROLE.test(text)) return true
  if (GREETING.test(text)) return false
  if (NAMED_ROLE.test(raw)) return true
  const end = ENDS_WITH_ROLE.exec(text)
  if (!end) return STARTS_WITH_OTHER.test(text)
  const before = text.slice(0, end.index)
  if (PREPOSITION.test(before)) return false
  if (!onlyJobs(text.slice(end.index))) return true
  // "Ada Lovelace Teacher Tel 555 ..." is the writer's own title.
  if (before && firstLine) return false
  return end[1] !== '' || /:\s*$/.test(raw)
}

/** "Referee: Grace Hopper", "My father George": the start of a sentence. */
function startsWithOther(raw: string, firstLine: boolean): boolean {
  const [label, ...rest] = raw.split(':')
  const text = subjectText(label)
  if (rest.length === 0)
    return (
      STARTS_WITH_OTHER.test(text) ||
      (NAMED_ROLE.test(label) && !GREETING.test(text)) ||
      (MY_ROLE.test(text) &&
        text.search(MY_ROLE) === 0 &&
        aboutOf(label).people.length > 0)
    )
  // "Children: 2, email ..." says nothing about whose email follows.
  const said = rest.join(':').trim()
  return (
    !/\b(?:child|children|kids?|dependants?|dependents?|siblings?|pets?)\b/.test(
      text,
    ) &&
    (said === '' ||
      (/^\p{Lu}/u.test(said) && !/^(?:available|on request)/i.test(said))) &&
    givesAway(`${label}:`, firstLine)
  )
}

/**
 * Whether the email, phone or link at [start, end) in a line belongs to
 * somebody else: "Referee email: ...", "My father George, ...", "... (referee)".
 */
export function isSomebodyElses(
  line: string,
  start: number,
  end: number,
  firstLine: boolean,
): boolean {
  const after =
    /^\s*(?:\(([^()]*)\)|[-–—]\s+([^,;|]*))/.exec(line.slice(end)) ?? []
  const note = after[1] ?? after[2] ?? ''
  const noted = aboutOf(note)
  if (noted.people.length > 0 && noted.bare) {
    const text = subjectText(note)
    if (MY_ROLE.test(text) || !onlyJobs(text)) return true
  }
  const sentence =
    line
      .slice(Math.max(0, start - CONTEXT), start)
      .replace(CONTACT_DETAIL, ' , ')
      .split(SENTENCE_END)
      .at(-1) ?? ''
  const cells = sentence.split(CELL_END)
  const clauses = (cells.at(-1) ?? '').split(CLAUSE_END)
  const near = clauses.at(-1) ?? ''
  if (givesAway(near, firstLine)) return true
  if (/\b(?:my|me|mine|i)\b/i.test(near)) return false
  if (startsWithOther(clauses[0], firstLine)) return true
  // "Father's name: George | Phone: ..." starts a new detail of the writer.
  const head = cells[0].split(CLAUSE_END)[0]
  return (
    cells.length > 1 &&
    startsWithOther(head, firstLine) &&
    (!near.includes(':') || STARTS_WITH_CONTACT.test(subjectText(head)))
  )
}

/** The name at the top of a CV: its first line that is no heading or role. */
export function leadingName(
  lines: ReadonlyArray<string | undefined>,
): string | undefined {
  const line = lines.find((item) => {
    if (!item) return false
    if (item.length > 100) return true
    const about = aboutOf(item)
    const text = subjectText(item)
    return !(
      about.people.some((names) => !names.includes(COMPANY)) &&
      (about.bare || STARTS_WITH_OTHER.test(text) || HAS_JOB.test(text))
    )
  })
  return line && NAME_LINE.test(line) && !KEY_VALUE_LINE.test(line)
    ? line
    : undefined
}
