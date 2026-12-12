/**
 * The product survey: a fixed set of short questions shown one at a time. They
 * appear instantly; no model is involved.
 */

export interface SurveyQuestion {
  id: string
  text: string
  placeholder: string
}

export const SURVEY_QUESTIONS: readonly SurveyQuestion[] = [
  {
    id: 'job',
    text: 'What did you last use Roo for?',
    placeholder:
      'A real example, e.g. “compared three hotels and put them in a table”',
  },
  {
    id: 'before',
    text: 'How did you do that before Roo?',
    placeholder: 'Another browser or app, by hand, someone else…',
  },
  {
    id: 'works',
    text: 'What does Roo do well for you?',
    placeholder: 'What you’d miss if Roo went away',
  },
  {
    id: 'frustrations',
    text: 'Where did Roo get in the way?',
    placeholder: 'Anything that failed, felt slow, confusing or hard to trust',
  },
  {
    id: 'tenx',
    text: 'What would make Roo 10× more useful for you?',
    placeholder: 'Big or small, anything goes',
  },
  {
    id: 'else',
    text: 'Anything else you want the developer to know?',
    placeholder: 'Optional',
  },
]

export const MAX_ANSWER_CHARS = 4_000

export interface SurveyAnswer {
  questionId: string
  question: string
  answer: string
}

/** One finished survey, kept in this browser. */
export interface SurveyResponse {
  id: string
  completedAt: string
  answers: SurveyAnswer[]
  /** When it was sent to the developer; absent if it was not sent. */
  sentAt?: string
}

export function buildSurveyResponse(
  answers: Record<string, string>,
  now: Date = new Date(),
  id: string = crypto.randomUUID(),
): SurveyResponse {
  return {
    id,
    completedAt: now.toISOString(),
    answers: SURVEY_QUESTIONS.map((q) => ({
      questionId: q.id,
      question: q.text,
      answer: (answers[q.id] ?? '').trim().slice(0, MAX_ANSWER_CHARS),
    })),
  }
}

export const answeredCount = (response: SurveyResponse): number =>
  response.answers.filter((a) => a.answer.length > 0).length
