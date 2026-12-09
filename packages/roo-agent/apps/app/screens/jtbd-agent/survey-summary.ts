import dayjs from 'dayjs'

/**
 * The product survey's result: what the interview found, built from the
 * model's JSON summary and the transcript. Kept on this machine; the user
 * decides whether any of it reaches the Roo developers.
 */

export interface SurveyTranscriptEntry {
  role: 'user' | 'assistant'
  content: string
}

export interface SurveyModelInfo {
  provider: string
  model: string
}

export interface SurveyInsights {
  job: string
  trigger: string
  previousSolution: string
  whatWorks: string[]
  frustrations: string[]
  tenXIdeas: string[]
  quotes: string[]
  oneLineSummary: string
}

export interface SurveySummary {
  version: 1
  id: string
  completedAt: string
  /** The model that ran the interview; null when the server never said. */
  model: SurveyModelInfo | null
  /** Null when the model's summary was unavailable or unreadable. */
  insights: SurveyInsights | null
  /** Why insights are missing, when they are. */
  insightsError?: string
  questionsAnswered: number
  transcript: SurveyTranscriptEntry[]
}

const MAX_FIELD_CHARS = 1_000
const MAX_LIST_ITEMS = 10
const MAX_QUOTES = 3

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_FIELD_CHARS) : ''
}

function asList(value: unknown, max = MAX_LIST_ITEMS): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map(asText)
    .filter((item) => item.length > 0)
    .slice(0, max)
}

/**
 * Reads the model's summary. Models wrap JSON in fences or add a sentence
 * around it, so the outermost object is taken. Anything that is not an object
 * with at least one non-empty field reads as no summary at all.
 */
export function parseSurveyInsights(text: string): SurveyInsights | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null

  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>

  const insights: SurveyInsights = {
    job: asText(record.job),
    trigger: asText(record.trigger),
    previousSolution: asText(record.previousSolution),
    whatWorks: asList(record.whatWorks),
    frustrations: asList(record.frustrations),
    tenXIdeas: asList(record.tenXIdeas),
    quotes: asList(record.quotes, MAX_QUOTES),
    oneLineSummary: asText(record.oneLineSummary),
  }
  const hasContent = Object.values(insights).some((v) =>
    Array.isArray(v) ? v.length > 0 : v.length > 0,
  )
  return hasContent ? insights : null
}

export function buildSurveySummary(params: {
  id: string
  completedAt: Date
  transcript: SurveyTranscriptEntry[]
  model: SurveyModelInfo | null
  /** The model's raw summary text, or null when the request failed. */
  insightsText: string | null
  /** Why the summary request failed, when it did. */
  insightsError?: string
}): SurveySummary {
  const transcript = params.transcript
    .map((entry) => ({ role: entry.role, content: entry.content.trim() }))
    .filter((entry) => entry.content.length > 0)
  const insights =
    params.insightsText === null
      ? null
      : parseSurveyInsights(params.insightsText)

  let insightsError: string | undefined
  if (!insights) {
    insightsError =
      params.insightsError ??
      (params.insightsText === null
        ? 'The model summary was unavailable'
        : 'The model summary could not be read')
  }

  return {
    version: 1,
    id: params.id,
    completedAt: params.completedAt.toISOString(),
    model: params.model,
    insights,
    ...(insightsError ? { insightsError } : {}),
    questionsAnswered: transcript.filter((e) => e.role === 'user').length,
    transcript,
  }
}

/** A title for the result, from the summary when there is one. */
export function surveySummaryTitle(summary: SurveySummary): string {
  return (
    summary.insights?.oneLineSummary ||
    summary.insights?.job ||
    'Roo product survey'
  )
}

function section(heading: string, body: string): string {
  return body ? `## ${heading}\n\n${body}\n` : ''
}

function bullets(items: string[]): string {
  return items.map((item) => `- ${item}`).join('\n')
}

/** Everything but the transcript: the part worth reading first. */
export function surveyInsightsMarkdown(summary: SurveySummary): string {
  const { insights } = summary
  if (!insights) {
    return `_No model summary is available (${summary.insightsError ?? 'unknown reason'}). The full transcript is below._\n`
  }
  return [
    insights.oneLineSummary ? `**Summary:** ${insights.oneLineSummary}\n` : '',
    section('The job', insights.job),
    section('What prompted it', insights.trigger),
    section('Before Roo', insights.previousSolution),
    section('What works', bullets(insights.whatWorks)),
    section('Frustrations', bullets(insights.frustrations)),
    section('What would make Roo 10x better', bullets(insights.tenXIdeas)),
    section(
      'In their words',
      insights.quotes.map((quote) => `> ${quote}`).join('\n>\n'),
    ),
  ]
    .filter(Boolean)
    .join('\n')
}

export function surveyTranscriptMarkdown(summary: SurveySummary): string {
  return summary.transcript
    .map(
      (entry) =>
        `**${entry.role === 'user' ? 'User' : 'Interviewer'}:** ${entry.content}`,
    )
    .join('\n\n')
}

function metaLine(summary: SurveySummary): string {
  const parts = [
    `Completed ${dayjs(summary.completedAt).format('YYYY-MM-DD HH:mm')}`,
  ]
  if (summary.model) {
    parts.push(`model ${summary.model.provider} / ${summary.model.model}`)
  }
  parts.push(
    `${summary.questionsAnswered} answer${summary.questionsAnswered === 1 ? '' : 's'}`,
  )
  return `_${parts.join(' · ')}_`
}

export function surveySummaryToMarkdown(summary: SurveySummary): string {
  return [
    '# Roo product survey',
    '',
    metaLine(summary),
    '',
    surveyInsightsMarkdown(summary),
    '## Transcript',
    '',
    surveyTranscriptMarkdown(summary),
    '',
  ].join('\n')
}
