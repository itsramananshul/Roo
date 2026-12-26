/**
 * Whether a text is written like the name of a person or a company. The words
 * themselves say nothing: a Miller is no job and "New York" looks like a name,
 * so this only counts next to a label that asks for somebody.
 */

import { subjectText } from './fill-subjects'

const TITLES =
  /^(?:(?:dr|mr|mrs|ms|miss|mx|prof|sir|rev|herr|frau|sr|sra|srta|mme|mlle|shri|smt)\b\.?\s+)+/i
const PARTICLE =
  /^(?:af|al|bin|binti|da|de|del|della|den|der|di|do|dos|du|e|el|ibn|la|le|ten|ter|van|von|y|zu)$/i
const NAME_WORD = /^\p{Lu}[\p{L}\p{M}'’.-]*$/u
const LEGAL_FORM =
  /\s(?:ltd|limited|llc|llp|plc|inc|corp|corporation|gmbh|ag|kg|ohg|ug|e\.? ?v|s\.?a\.?r\.?l|s\.?r\.?l|s\.?a|b\.?v|n\.?v|pty|pvt)\b\.?/i

/** "Northwind Ltd", also with its address behind it. */
export const isCompanyName = (text: string) =>
  LEGAL_FORM.test(/^[^,|:\t\v]{0,80}/.exec(text)?.[0] ?? '')

/** "Eva Müller", "Smith, Bob", "J. de la Cruz", "Dr Alan Turner". */
export function isFullName(value: string): boolean {
  const text = value
    .trim()
    .replace(TITLES, '')
    .replace(/^([^,]+),\s*([^,]+)$/, '$2 $1')
  if (text.length > 60 || isCompanyName(text)) return false
  // Scripts without capitals: "王小明", "प्रिया राघवन".
  if (/^[\p{Lo}\p{M}\s·]{2,40}$/u.test(text)) return true
  const words = text.split(/\s+/)
  const names = words.filter((word) => !PARTICLE.test(word))
  return (
    words.length <= 6 &&
    names.length > 1 &&
    names.every((word) => NAME_WORD.test(word))
  )
}

export const nameWords = (name: string) =>
  subjectText(name)
    .split(' ')
    .filter((word) => word.length > 1)
