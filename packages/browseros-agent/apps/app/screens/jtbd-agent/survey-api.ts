import { getAgentServerUrl } from '@/lib/browseros/helpers'
import type { SurveyModelInfo, SurveyTranscriptEntry } from './survey-summary'

/**
 * The survey's calls to the local Roo server (apps/server src/api/routes/
 * survey.ts). The server runs each turn on the user's selected model; nothing
 * goes to a hosted service.
 */

/** The interviewer writes this, alone on its last line, when it is done. */
export const INTERVIEW_COMPLETE_MARKER = '[[INTERVIEW_COMPLETE]]'

export type SurveyStreamEvent =
  | { type: 'start'; model: SurveyModelInfo }
  | { type: 'text'; delta: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

/** Splits newline-delimited JSON, carrying an unfinished line over. */
export function parseNdjson(buffer: string): {
  events: SurveyStreamEvent[]
  rest: string
} {
  const lines = buffer.split('\n')
  const rest = lines.pop() ?? ''
  const events: SurveyStreamEvent[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      events.push(JSON.parse(trimmed) as SurveyStreamEvent)
    } catch {
      // A malformed line is skipped rather than ending the interview.
    }
  }
  return { events, rest }
}

/**
 * The visible text and whether the interviewer has finished. While a reply
 * streams, a marker that has only partly arrived is hidden too.
 */
export function splitCompletionMarker(text: string): {
  text: string
  complete: boolean
} {
  const index = text.indexOf(INTERVIEW_COMPLETE_MARKER)
  if (index !== -1)
    return { text: text.slice(0, index).trimEnd(), complete: true }
  for (let k = INTERVIEW_COMPLETE_MARKER.length - 1; k >= 2; k--) {
    if (text.endsWith(INTERVIEW_COMPLETE_MARKER.slice(0, k))) {
      return { text: text.slice(0, -k).trimEnd(), complete: false }
    }
  }
  return { text, complete: false }
}

async function errorFrom(response: Response): Promise<Error> {
  const data = (await response.json().catch(() => null)) as {
    message?: string
  } | null
  return new Error(data?.message ?? `Request failed: ${response.status}`)
}

export async function streamSurveyTurn(params: {
  messages: SurveyTranscriptEntry[]
  maxQuestions: number
  signal: AbortSignal
  onModel: (model: SurveyModelInfo) => void
  onText: (accumulated: string) => void
}): Promise<string> {
  const serverUrl = await getAgentServerUrl()
  const response = await fetch(`${serverUrl}/survey/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: params.messages,
      maxQuestions: params.maxQuestions,
    }),
    signal: params.signal,
  })
  if (!response.ok) throw await errorFrom(response)

  const reader = response.body?.getReader()
  if (!reader) throw new Error('The survey response could not be read')

  const decoder = new TextDecoder()
  let buffer = ''
  let accumulated = ''
  let finished = false
  try {
    while (!finished) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const parsed = parseNdjson(done ? `${buffer}\n` : buffer)
      buffer = parsed.rest
      for (const event of parsed.events) {
        if (event.type === 'start') params.onModel(event.model)
        else if (event.type === 'text') {
          accumulated += event.delta
          params.onText(accumulated)
        } else if (event.type === 'error') {
          throw new Error(event.message)
        } else if (event.type === 'done') finished = true
      }
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }

  if (!finished) throw new Error('The model stopped before finishing its reply')
  if (!accumulated.trim()) throw new Error('The model returned an empty reply')
  return accumulated
}

export async function requestSurveySummary(params: {
  messages: SurveyTranscriptEntry[]
  signal?: AbortSignal
}): Promise<{ text: string; model: SurveyModelInfo | null }> {
  const serverUrl = await getAgentServerUrl()
  const response = await fetch(`${serverUrl}/survey/summary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: params.messages }),
    signal: params.signal,
  })
  if (!response.ok) throw await errorFrom(response)
  const data = (await response.json()) as {
    success: boolean
    text?: string
    model?: SurveyModelInfo
    message?: string
  }
  if (!data.success || !data.text) {
    throw new Error(data.message ?? 'The model summary was unavailable')
  }
  return { text: data.text, model: data.model ?? null }
}
