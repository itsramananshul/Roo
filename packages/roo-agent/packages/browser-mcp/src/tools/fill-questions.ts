/**
 * Labels that are questions: "How many years in your current position?" asks
 * for a number of years, although it names a position.
 */

import {
  conceptFromText,
  isExactOnly,
  isNonPostalAddress,
  normalizeLabel,
} from './fill-concepts'

/** "State your ..." asks for something; it is no state. */
const STATE_VERB =
  /^state (?=(?:your|the|any|whether|why|how|what|which|briefly|clearly|all)\b)|\b(?:please|kindly|(?:if )?(?:so|yes|no|other)) state (?=\S)/
/** Yes/no questions. "Do you have a website?" does ask for the website. */
const YES_NO =
  /^(?:please )?(?:are|do|did|have|has|is|was|were|will|does) (?:you|your|this|the|we|it|there)\b(?! have (?:an?|any)\b)/
/** From here on a question is about something else than what it names. */
const QUESTION = new RegExp(
  [
    '\\bhow (?:many|much|long|often|far|old|well|soon|familiar|did|do|does|has|have|is|are)\\b',
    '\\bwhy\\b',
    '\\bwhen (?:did|do|will|have|was|were|can)\\b',
    '\\bwhat (?:interests?|attracts?|attracted|motivates?|excites?|makes?|made|draws?|drew|brings?|do you (?:know|think|like|hope))\\b',
    '\\b(?:describe|explain|tell (?:us|me) (?:about|why|how|more))\\b',
  ].join('|'),
)
/** A phrase with one of these asks for a reason, a time or an amount. */
const OTHER_DETAIL = new RegExp(
  [
    '\\breasons? (?:for|why|to|you)\\b',
    '(?<!birth )\\b(?:years?|months?|time|length|duration|period|tenure)\\b(?: \\w+){0,3} (?:at|in|with)\\b',
    '\\b(?:start|starting|end|leaving|joining|hire) date\\b',
    '\\bdates? (?:you )?(?:started|left|joined|moved)\\b',
    '\\bnotice period\\b',
    '\\b(?:salary|responsibilities|duties)\\b',
  ].join('|'),
)

/** What is left of one phrase without the part that asks something else. */
function askedIn(phrase: string): string {
  const text = normalizeLabel(phrase).replace(STATE_VERB, '')
  if (YES_NO.test(text) || OTHER_DETAIL.test(text)) return ''
  return text.replace(new RegExp(`(?:${QUESTION.source}).*$`), '').trim()
}

/**
 * What a label or data key asks for, or "other" when it is a question that
 * only mentions a known detail.
 */
export function askedConcept(
  label: string,
): ReturnType<typeof conceptFromText> | 'other' {
  if (isNonPostalAddress(label)) return 'other'
  const whole = conceptFromText(label)
  // "Cover letter: why do you want this position?" takes any text.
  if (whole?.exact || whole?.concept === 'message') return whole
  // Remarks in brackets do not change what is asked.
  const main = label.replace(/\([^)]*\)/g, ' ')
  const phrases = (normalizeLabel(main) ? main : label).split(/[?!\n]+/)
  const texts = phrases.map(normalizeLabel)
  const asked = phrases.map(askedIn)
  if (asked.every((text, index) => text === texts[index])) return whole
  const rest = conceptFromText(asked.filter(Boolean).join(' '))
  return rest && !isExactOnly(rest.phrase) ? { ...rest, exact: false } : 'other'
}
