/**
 * Labels and values of one line of free text. The contact line of a CV holds
 * several of them ("Phone: 555-123-4567 | Email: jane@example.com"), and each
 * value ends where the next detail starts.
 */

import { type Concept, conceptFromText } from './fill-concepts'
import { aboutOf } from './fill-subjects'
import { KEY_VALUE_LINE } from './fill-text-people'

export interface LinePart {
  key: string
  value: string
  /** The value is the end of its line, so it may go on in the next one. */
  last: boolean
}

const SEPARATOR = /[|•\t]|\s·\s/g
/** "Email: jane@example.com", but not "https://..." or "9:30". */
const LABELLED =
  /^(?!https?:)([A-Za-z][A-Za-z0-9 .'&/()#_-]{0,48}?)\s*[:：]\s*\S/i
/** An email address, a link or a phone number and nothing else. */
const DETAIL =
  /^(?:[^\s@]+@[^\s@]+\.[a-z]{2,}|(?:https?:\/\/|www\.)\S+|(?:\+|\(|\b)\d[\d\s().-]{6,}\d)$/i
/** The label of another contact detail inside a value: "555 1234, Email: ...". */
const NEXT_CONTACT =
  /[\s,;/–-](?:(?:home|work|office|business|private|personal|emergency) )?(?:phone|telephone|tel|mobile|cell|fax|e-?mail|website|linkedin|github)(?: (?:number|no|address))?\.?\s*[:：]/i

/** What is left between two details: "555 1234, " or "555 1234 / ". */
const LOOSE_END = /[\s,;/–-]+$/

/** Details that never hold another one; other values may be any text. */
const CONTACT: ReadonlySet<Concept> = new Set([
  'name',
  'given-name',
  'family-name',
  'email',
  'tel',
  'street-address',
  'address-line1',
  'address-line2',
  'address-line3',
  'address-level2',
  'address-level1',
  'postal-code',
  'country',
])

/** A value up to the label of the next contact detail in it. */
function cutValue(
  concept: Concept | undefined,
  text: string,
): { value: string; cut: boolean } {
  const value = text.trim()
  const at = concept && CONTACT.has(concept) ? value.search(NEXT_CONTACT) : -1
  return at > 0
    ? { value: value.slice(0, at).replace(LOOSE_END, ''), cut: true }
    : { value, cut: false }
}

/**
 * Cuts a line at its separators where another label starts. A contact detail
 * also ends before an email address, link or number without a label, and a
 * phone number at any separator.
 */
function cutLine(key: string, text: string): LinePart[] {
  const parts: LinePart[] = []
  let open: { key: string; start: number } | undefined = { key, start: 0 }
  const close = (end: number) => {
    if (!open) return
    const concept = conceptFromText(open.key)?.concept
    const { value, cut } = cutValue(concept, text.slice(open.start, end))
    parts.push({ key: open.key, value, last: end === text.length && !cut })
    open = undefined
  }
  for (const { index, 0: separator } of text.matchAll(SEPARATOR)) {
    const start = index + separator.length
    const rest = text.slice(start, start + 200).trimStart()
    const label = LABELLED.exec(rest)?.[1]
    if (label) {
      close(index)
      open = {
        key: label.trim(),
        start: start + text.slice(start).search(/[:：]/) + 1,
      }
      continue
    }
    const concept = open && conceptFromText(open.key)?.concept
    if (!concept || !CONTACT.has(concept)) continue
    if (concept === 'tel' || DETAIL.test(rest.split(SEPARATOR)[0].trim()))
      close(index)
  }
  close(text.length)
  return parts
}

/** The labelled details of a line, or none. */
export function lineParts(line: string): LinePart[] {
  const match = KEY_VALUE_LINE.exec(line)
  if (!match || /^https?$/i.test(match[1])) return []
  const [, key, value] = match
  // "Languages: Frontend: JS | Backend: Go" is one answer.
  if (LABELLED.test(value)) return [{ key: key.trim(), value, last: true }]
  const parts: LinePart[] = []
  let owner: { key: string; bare: boolean } | undefined
  for (const part of cutLine(key.trim(), value)) {
    const { people, bare } = aboutOf(part.key)
    if (people.length > 0) owner = { key: part.key, bare }
    // "Referee: Grace Hopper | Phone: ..." is her phone. Whose phone follows
    // "Father's name: George" is for the search by shape to say.
    else if (owner?.bare) part.key = `${owner.key} ${part.key}`
    else if (owner) continue
    if (part.value) parts.push(part)
  }
  return parts
}
