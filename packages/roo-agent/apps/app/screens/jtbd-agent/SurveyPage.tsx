import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  History,
  Loader2,
  Pencil,
  RotateCcw,
  Send,
} from 'lucide-react'
import { type FC, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { jtbdPopupStorage } from '@/lib/jtbd-popup/storage'
import { logError } from '@/lib/log-error'
import { cn } from '@/lib/utils'
import { Header } from './SurveyHeader'
import {
  answeredCount,
  buildSurveyResponse,
  MAX_ANSWER_CHARS,
  SURVEY_QUESTIONS,
  type SurveyResponse,
} from './survey-questions'
import {
  saveSurveyResponse,
  surveyResponsesStorage,
} from './survey-results-storage'
import { sendSurveyResponse } from './survey-send'

type Step =
  | { kind: 'welcome' }
  | { kind: 'question'; index: number }
  | { kind: 'review' }
  | { kind: 'done'; response: SurveyResponse }

async function markSurveyTaken() {
  try {
    const current = await jtbdPopupStorage.getValue()
    if (!current.surveyTaken) {
      await jtbdPopupStorage.setValue({ ...current, surveyTaken: true })
    }
  } catch (e) {
    logError(e, { message: 'Failed to record that the survey was taken' })
  }
}

function useLastResponse(): SurveyResponse | undefined {
  const [last, setLast] = useState<SurveyResponse | undefined>()
  useEffect(() => {
    let active = true
    surveyResponsesStorage
      .getValue()
      .then((value) => {
        if (active) setLast(value[0])
      })
      .catch((e) => logError(e, { message: 'Failed to load saved surveys' }))
    const unwatch = surveyResponsesStorage.watch((value) => setLast(value[0]))
    return () => {
      active = false
      unwatch()
    }
  }, [])
  return last
}

const Card: FC<{ className?: string; children: React.ReactNode }> = ({
  className,
  children,
}) => (
  <div
    className={cn(
      'roo-glass rounded-2xl border border-border p-6 shadow-sm',
      className,
    )}
  >
    {children}
  </div>
)

const Progress: FC<{ index: number }> = ({ index }) => (
  <div className="mb-5 flex items-center gap-3">
    <div className="flex flex-1 gap-1.5">
      {SURVEY_QUESTIONS.map((q, i) => (
        <div
          key={q.id}
          className={cn(
            'h-1.5 flex-1 rounded-full transition-colors',
            i <= index ? 'bg-[#3466f6]' : 'bg-muted',
          )}
        />
      ))}
    </div>
    <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
      {index + 1} of {SURVEY_QUESTIONS.length}
    </span>
  </div>
)

export const SurveyPage: FC = () => {
  const [step, setStep] = useState<Step>({ kind: 'welcome' })
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lastResponse = useLastResponse()

  const questionIndex = step.kind === 'question' ? step.index : -1
  useEffect(() => {
    if (questionIndex >= 0) textareaRef.current?.focus()
  }, [questionIndex])

  const start = () => {
    void markSurveyTaken()
    setAnswers({})
    setSendError(null)
    setStep({ kind: 'question', index: 0 })
  }

  const next = (index: number) => {
    if (index + 1 < SURVEY_QUESTIONS.length) {
      setStep({ kind: 'question', index: index + 1 })
    } else {
      setStep({ kind: 'review' })
    }
  }

  const finish = async (send: boolean) => {
    const response = buildSurveyResponse(answers)
    setSendError(null)
    if (send) {
      setSending(true)
      try {
        await sendSurveyResponse(response)
        response.sentAt = new Date().toISOString()
      } catch (e) {
        setSending(false)
        setSendError(
          e instanceof Error ? e.message : 'Sending failed. Try again.',
        )
        return
      }
      setSending(false)
    }
    try {
      await saveSurveyResponse(response)
    } catch (e) {
      logError(e, { message: 'Failed to save the survey' })
    }
    setStep({ kind: 'done', response })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>, index: number) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      next(index)
    }
  }

  const reviewResponse = buildSurveyResponse(answers)
  const nothingAnswered = answeredCount(reviewResponse) === 0

  return (
    <div className="fade-in slide-in-from-bottom-5 animate-in space-y-6 duration-500">
      <Header />

      {step.kind === 'welcome' && (
        <Card className="p-8 text-center">
          <h3 className="mb-2 font-semibold text-lg">
            Tell me how Roo works for you
          </h3>
          <p className="mx-auto mb-6 max-w-md text-muted-foreground text-sm">
            {SURVEY_QUESTIONS.length} short questions, about 2 minutes. Skip any
            you like. At the end you see everything you wrote and decide whether
            to send it.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button onClick={start} size="lg">
              Start
              <ArrowRight className="ml-1.5 h-4 w-4" />
            </Button>
            {lastResponse && (
              <Button
                onClick={() =>
                  setStep({ kind: 'done', response: lastResponse })
                }
                variant="outline"
                size="lg"
              >
                <History className="mr-2 h-4 w-4" />
                View last answers
              </Button>
            )}
          </div>
        </Card>
      )}

      {step.kind === 'question' &&
        (() => {
          const question = SURVEY_QUESTIONS[step.index]
          const value = answers[question.id] ?? ''
          const isLast = step.index === SURVEY_QUESTIONS.length - 1
          return (
            <Card key={question.id} className="fade-in animate-in duration-200">
              <Progress index={step.index} />
              <label
                htmlFor={`survey-${question.id}`}
                className="mb-3 block font-semibold text-xl tracking-tight"
              >
                {question.text}
              </label>
              <Textarea
                id={`survey-${question.id}`}
                ref={textareaRef}
                value={value}
                maxLength={MAX_ANSWER_CHARS}
                onChange={(e) =>
                  setAnswers((a) => ({ ...a, [question.id]: e.target.value }))
                }
                onKeyDown={(e) => onKeyDown(e, step.index)}
                placeholder={question.placeholder}
                className="min-h-[120px] resize-none text-[15px]"
              />
              <div className="mt-4 flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={step.index === 0}
                  onClick={() =>
                    setStep({ kind: 'question', index: step.index - 1 })
                  }
                >
                  <ArrowLeft className="mr-1 h-4 w-4" />
                  Back
                </Button>
                <span className="ml-auto hidden text-muted-foreground text-xs sm:inline">
                  Enter for next · Shift+Enter for a new line
                </span>
                <Button onClick={() => next(step.index)}>
                  {value.trim() ? (isLast ? 'Review' : 'Next') : 'Skip'}
                  <ArrowRight className="ml-1.5 h-4 w-4" />
                </Button>
              </div>
            </Card>
          )
        })()}

      {step.kind === 'review' && (
        <Card className="fade-in animate-in duration-200">
          <h3 className="mb-1 font-semibold text-lg">Your answers</h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Check them, then send them to the developer of Roo. Only these
            answers, your Roo version and your operating system are sent.
          </p>
          <ol className="space-y-3">
            {reviewResponse.answers.map((a, i) => (
              <li
                key={a.questionId}
                className="group rounded-xl border border-border bg-background/50 p-3"
              >
                <div className="flex items-start gap-2">
                  <p className="flex-1 font-medium text-sm">{a.question}</p>
                  <button
                    type="button"
                    className="text-muted-foreground opacity-60 hover:opacity-100"
                    onClick={() => setStep({ kind: 'question', index: i })}
                    aria-label={`Edit answer to: ${a.question}`}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                </div>
                <p
                  className={cn(
                    'mt-1 whitespace-pre-wrap text-sm',
                    a.answer
                      ? 'text-foreground/90'
                      : 'text-muted-foreground italic',
                  )}
                >
                  {a.answer || 'Skipped'}
                </p>
              </li>
            ))}
          </ol>
          {sendError && (
            <p className="mt-4 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-sm">
              {sendError}
            </p>
          )}
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Button
              onClick={() => finish(true)}
              disabled={sending || nothingAnswered}
            >
              {sending ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-1.5 h-4 w-4" />
              )}
              {sending ? 'Sending…' : 'OK, send'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => finish(false)}
              disabled={sending || nothingAnswered}
            >
              Keep it on this computer
            </Button>
          </div>
        </Card>
      )}

      {step.kind === 'done' && (
        <Card className="fade-in animate-in duration-200">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-green-500/10">
              {step.response.sentAt ? (
                <CheckCircle2 className="h-5 w-5 text-green-500" />
              ) : (
                <Check className="h-5 w-5 text-green-500" />
              )}
            </div>
            <div>
              <h3 className="font-semibold text-lg">Thank you!</h3>
              <p className="text-muted-foreground text-sm">
                {step.response.sentAt
                  ? 'Your answers were sent to the developer of Roo.'
                  : 'Your answers are saved on this computer and were not sent.'}
              </p>
            </div>
          </div>
          <ol className="space-y-2.5">
            {step.response.answers
              .filter((a) => a.answer)
              .map((a) => (
                <li key={a.questionId} className="text-sm">
                  <p className="font-medium">{a.question}</p>
                  <p className="whitespace-pre-wrap text-muted-foreground">
                    {a.answer}
                  </p>
                </li>
              ))}
          </ol>
          <Button className="mt-5" variant="outline" size="sm" onClick={start}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
            Take it again
          </Button>
        </Card>
      )}
    </div>
  )
}
