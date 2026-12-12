import { describe, expect, it } from 'bun:test'
import {
  answeredCount,
  buildSurveyResponse,
  MAX_ANSWER_CHARS,
  SURVEY_QUESTIONS,
} from './survey-questions'
import {
  buildSurveyPayload,
  SURVEY_FEEDBACK_ENDPOINT,
  sendSurveyResponse,
} from './survey-send'

const fixed = new Date('2026-12-11T12:00:00Z')

describe('buildSurveyResponse', () => {
  it('lists every question in order, trimmed, with skipped ones empty', () => {
    const r = buildSurveyResponse({ job: '  booked a hotel  ' }, fixed, 'id-1')
    expect(r.id).toBe('id-1')
    expect(r.completedAt).toBe(fixed.toISOString())
    expect(r.answers.map((a) => a.questionId)).toEqual(
      SURVEY_QUESTIONS.map((q) => q.id),
    )
    expect(r.answers[0].answer).toBe('booked a hotel')
    expect(r.answers[1].answer).toBe('')
    expect(answeredCount(r)).toBe(1)
  })

  it('caps very long answers', () => {
    const r = buildSurveyResponse({ job: 'x'.repeat(MAX_ANSWER_CHARS + 50) })
    expect(r.answers[0].answer.length).toBe(MAX_ANSWER_CHARS)
  })
})

describe('sendSurveyResponse', () => {
  const response = buildSurveyResponse({ job: 'a', tenx: 'b' }, fixed, 'id-2')

  it('sends only the questions, answers, version and platform', () => {
    const payload = buildSurveyPayload(response, {
      appVersion: '0.0.187',
      platform: 'macOS',
    })
    expect(Object.keys(payload).sort()).toEqual([
      'answers',
      'appVersion',
      'platform',
    ])
    expect(payload.answers[0]).toEqual({
      question: SURVEY_QUESTIONS[0].text,
      answer: 'a',
    })
  })

  it('posts JSON to the website endpoint', async () => {
    let seen: { url: string; init?: RequestInit } | null = null
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      seen = { url, init }
      return new Response('{"ok":true}', { status: 200 })
    }) as unknown as typeof fetch
    await sendSurveyResponse(response, fakeFetch)
    expect(seen).not.toBeNull()
    const call = seen as unknown as { url: string; init: RequestInit }
    expect(call.url).toBe(SURVEY_FEEDBACK_ENDPOINT)
    expect(call.init.method).toBe('POST')
    expect(JSON.parse(String(call.init.body)).answers).toHaveLength(
      SURVEY_QUESTIONS.length,
    )
  })

  it('reports the server error message when sending fails', async () => {
    const fakeFetch = (async () =>
      new Response('{"ok":false,"error":"Too many responses, try later"}', {
        status: 429,
      })) as unknown as typeof fetch
    await expect(sendSurveyResponse(response, fakeFetch)).rejects.toThrow(
      'Too many responses, try later',
    )
  })
})
