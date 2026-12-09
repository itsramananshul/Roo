import { useEffect, useRef, useState } from 'react'
import { jtbdPopupStorage } from '@/lib/jtbd-popup/storage'
import { sentry } from '@/lib/sentry/sentry'
import {
  requestSurveySummary,
  splitCompletionMarker,
  streamSurveyTurn,
} from './survey-api'
import {
  saveSurveyResult,
  surveyResultsStorage,
} from './survey-results-storage'
import {
  buildSurveySummary,
  type SurveyModelInfo,
  type SurveySummary,
  type SurveyTranscriptEntry,
} from './survey-summary'

export type Message = {
  id: string
  role: 'user' | 'assistant'
  content: string
}

type Phase = 'idle' | 'active' | 'summarizing' | 'completed'

const DEFAULT_MAX_QUESTIONS = 7
const MIN_QUESTIONS = 3
const MAX_QUESTIONS = 10
/**
 * Answers past the requested length before the page wraps up on its own, in
 * case the model never writes its completion marker.
 */
const OVERRUN_ANSWERS = 3

/** The interview length asked for in the page URL, kept to a sensible range. */
export function clampMaxQuestions(value?: number): number {
  if (value === undefined || !Number.isFinite(value))
    return DEFAULT_MAX_QUESTIONS
  return Math.min(MAX_QUESTIONS, Math.max(MIN_QUESTIONS, Math.round(value)))
}

function toTranscript(messages: Message[]): SurveyTranscriptEntry[] {
  return messages
    .filter((m) => m.content.trim().length > 0)
    .map(({ role, content }) => ({ role, content }))
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error('Unknown error')
}

const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError'

async function markSurveyTaken() {
  const current = await jtbdPopupStorage.getValue()
  if (!current.surveyTaken) {
    await jtbdPopupStorage.setValue({ ...current, surveyTaken: true })
  }
}

/** The product survey: an interview on the user's model, then its summary. */
export function useSurveyInterview(options: { maxQuestions?: number } = {}) {
  const maxQuestions = clampMaxQuestions(options.maxQuestions)

  const [phase, setPhase] = useState<Phase>('idle')
  const [messages, setMessagesState] = useState<Message[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [summary, setSummary] = useState<SurveySummary | null>(null)
  const [model, setModel] = useState<SurveyModelInfo | null>(null)
  const messagesRef = useRef<Message[]>([])
  const modelRef = useRef<SurveyModelInfo | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const setMessages = (next: Message[]) => {
    messagesRef.current = next
    setMessagesState(next)
  }

  const updateLastMessage = (content: string) => {
    const current = messagesRef.current
    if (current.length === 0) return
    setMessages([
      ...current.slice(0, -1),
      { ...current[current.length - 1], content },
    ])
  }

  const finish = async () => {
    abortRef.current?.abort()
    const transcript = toTranscript(messagesRef.current)
    if (!transcript.some((m) => m.role === 'user')) return

    setPhase('summarizing')
    setIsStreaming(false)
    setError(null)
    const controller = new AbortController()
    abortRef.current = controller

    let insightsText: string | null = null
    let insightsError: string | undefined
    try {
      const result = await requestSurveySummary({
        messages: transcript,
        signal: controller.signal,
      })
      insightsText = result.text
      modelRef.current = result.model ?? modelRef.current
    } catch (e) {
      if (controller.signal.aborted) return
      // The answers are still worth keeping without the model's summary.
      insightsError = asError(e).message
    }

    const built = buildSurveySummary({
      id: crypto.randomUUID(),
      completedAt: new Date(),
      transcript,
      model: modelRef.current,
      insightsText,
      insightsError,
    })
    try {
      await saveSurveyResult(built)
    } catch (e) {
      sentry.captureException(e, {
        extra: { message: 'Failed to save the survey result' },
      })
    }
    abortRef.current = null
    setSummary(built)
    setPhase('completed')
  }

  const runTurn = async (history: Message[]) => {
    const controller = new AbortController()
    abortRef.current = controller
    setMessages([
      ...history,
      { id: crypto.randomUUID(), role: 'assistant', content: '' },
    ])
    setIsStreaming(true)
    setError(null)

    try {
      const reply = await streamSurveyTurn({
        messages: toTranscript(history),
        maxQuestions,
        signal: controller.signal,
        onModel: (info) => {
          modelRef.current = info
          setModel(info)
        },
        onText: (text) => updateLastMessage(splitCompletionMarker(text).text),
      })
      const { text, complete } = splitCompletionMarker(reply)
      updateLastMessage(text)
      setIsStreaming(false)
      abortRef.current = null

      const answers = history.filter((m) => m.role === 'user').length
      if (complete || answers >= maxQuestions + OVERRUN_ANSWERS) {
        await finish()
      }
    } catch (e) {
      if (isAbort(e)) return
      // Drop the empty reply placeholder so a retry starts clean.
      const current = messagesRef.current
      const last = current[current.length - 1]
      if (last?.role === 'assistant' && !last.content.trim()) {
        setMessages(current.slice(0, -1))
      }
      setError(asError(e))
      setIsStreaming(false)
      abortRef.current = null
    }
  }

  const start = async () => {
    try {
      await markSurveyTaken()
    } catch (e) {
      sentry.captureException(e, {
        extra: { message: 'Failed to record that the survey was taken' },
      })
    }
    setSummary(null)
    setPhase('active')
    await runTurn([])
  }

  const respond = async (text: string) => {
    const content = text.trim()
    if (!content || isStreaming) return
    await runTurn([
      ...messagesRef.current,
      { id: crypto.randomUUID(), role: 'user', content },
    ])
  }

  /** Asks again for the reply that failed. */
  const retry = async () => {
    if (isStreaming) return
    await runTurn(messagesRef.current)
  }

  const stop = () => {
    abortRef.current?.abort()
    abortRef.current = null
    setIsStreaming(false)
  }

  const reset = () => {
    stop()
    setMessages([])
    setError(null)
    setSummary(null)
    setPhase('idle')
  }

  /** Shows a result saved earlier. */
  const showSummary = (saved: SurveySummary) => {
    stop()
    setSummary(saved)
    setPhase('completed')
  }

  // A survey left mid-reply must not keep streaming into an unmounted page.
  useEffect(() => () => abortRef.current?.abort(), [])

  return {
    phase,
    messages,
    isStreaming,
    error,
    summary,
    model,
    maxQuestions,
    answeredCount: messages.filter((m) => m.role === 'user').length,
    start,
    respond,
    retry,
    finish,
    stop,
    reset,
    showSummary,
  }
}

/** The saved results, newest first, kept up to date with storage. */
export function useSavedSurveyResults() {
  const [results, setResults] = useState<SurveySummary[]>([])

  useEffect(() => {
    let active = true
    surveyResultsStorage
      .getValue()
      .then((value) => {
        if (active) setResults(value)
      })
      .catch((e) =>
        sentry.captureException(e, {
          extra: { message: 'Failed to load saved survey results' },
        }),
      )
    const unwatch = surveyResultsStorage.watch((value) => setResults(value))
    return () => {
      active = false
      unwatch()
    }
  }, [])

  return results
}
