import {
  type SurveySummary,
  surveyInsightsMarkdown,
  surveySummaryTitle,
  surveyTranscriptMarkdown,
} from './survey-summary'

/**
 * "Send feedback to the Roo developers": a prefilled GitHub issue the user
 * reviews and submits themselves. Nothing is sent until they press Submit on
 * GitHub.
 */

/** Where the owner collects feedback. */
export const FEEDBACK_ISSUE_BASE_URL =
  'https://github.com/itsramananshul/Roo/issues/new'
const FEEDBACK_ISSUE_LABEL = 'Feedback'

/**
 * GitHub rejects issue-form URLs much past 8 KB, and browsers and proxies
 * start to fail around there too, so the whole URL stays under this.
 */
export const MAX_FEEDBACK_URL_LENGTH = 8_000
const MAX_TITLE_CHARS = 100

export const TRUNCATION_NOTE =
  '\n\n_…truncated to fit a GitHub link. The full summary is saved in Roo._'

/** Shortens by code points so an emoji or other astral character is never split. */
function clipChars(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

function buildFeedbackIssueBody(summary: SurveySummary): string {
  const model = summary.model
    ? `${summary.model.provider} / ${summary.model.model}`
    : 'unknown'
  return [
    '<!-- Review and edit before submitting. Remove anything you do not want to share. -->',
    '',
    `Submitted from the Roo product survey · ${summary.questionsAnswered} answers · model: ${model}`,
    '',
    surveyInsightsMarkdown(summary),
    '<details><summary>Interview transcript</summary>',
    '',
    surveyTranscriptMarkdown(summary),
    '',
    '</details>',
  ].join('\n')
}

/**
 * Longest prefix of `body` (plus the truncation note) whose encoded form fits
 * in `budget` characters. Binary search over code points.
 */
function clipEncodedBody(body: string, budget: number): string {
  if (encodeURIComponent(body).length <= budget) return body
  const chars = Array.from(body)
  const fits = (n: number) =>
    encodeURIComponent(chars.slice(0, n).join('') + TRUNCATION_NOTE).length <=
    budget
  if (!fits(0)) return ''
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid - 1
  }
  return chars.slice(0, lo).join('') + TRUNCATION_NOTE
}

export function buildFeedbackIssueUrl(
  summary: SurveySummary,
  maxLength: number = MAX_FEEDBACK_URL_LENGTH,
): string {
  const title = `Feedback: ${clipChars(surveySummaryTitle(summary), MAX_TITLE_CHARS)}`
  const prefix =
    `${FEEDBACK_ISSUE_BASE_URL}?title=${encodeURIComponent(title)}` +
    `&labels=${encodeURIComponent(FEEDBACK_ISSUE_LABEL)}&body=`
  const body = clipEncodedBody(
    buildFeedbackIssueBody(summary),
    maxLength - prefix.length,
  )
  return prefix + encodeURIComponent(body)
}
