import { describe, expect, it } from 'bun:test'
import {
  buildFeedbackIssueUrl,
  FEEDBACK_ISSUE_BASE_URL,
  MAX_FEEDBACK_URL_LENGTH,
  TRUNCATION_NOTE,
} from './survey-feedback-url'
import { buildSurveySummary } from './survey-summary'

function summaryWith(
  answer: string,
  oneLineSummary = 'Books trains & hotels?',
) {
  return buildSurveySummary({
    id: 'id',
    completedAt: new Date('2026-12-09T10:00:00Z'),
    transcript: [
      { role: 'assistant', content: 'What do you use Roo for?' },
      { role: 'user', content: answer },
    ],
    model: { provider: 'openai', model: 'gpt-5.5' },
    insightsText: JSON.stringify({
      job: 'Travel booking',
      frustrations: ['Checkout #2 fails'],
      oneLineSummary,
    }),
  })
}

function parse(url: string) {
  const parsed = new URL(url)
  return {
    origin: `${parsed.origin}${parsed.pathname}`,
    title: parsed.searchParams.get('title') ?? '',
    labels: parsed.searchParams.get('labels'),
    body: parsed.searchParams.get('body') ?? '',
  }
}

describe('buildFeedbackIssueUrl', () => {
  it('prefills a labelled issue on the Roo repo, encoding every field', () => {
    const url = buildFeedbackIssueUrl(summaryWith('Trains & "hotels" + 100% ✓'))
    expect(url.startsWith(`${FEEDBACK_ISSUE_BASE_URL}?title=`)).toBe(true)
    // Reserved characters never leak into the query unencoded.
    expect(url).not.toContain(' ')
    expect(url.split('?')[1]?.split('&')).toHaveLength(3)

    const { origin, title, labels, body } = parse(url)
    expect(origin).toBe('https://github.com/itsramananshul/Roo/issues/new')
    expect(title).toBe('Feedback: Books trains & hotels?')
    expect(labels).toBe('Feedback')
    expect(body).toContain('**Summary:** Books trains & hotels?')
    expect(body).toContain('- Checkout #2 fails')
    expect(body).toContain('Trains & "hotels" + 100% ✓')
    expect(body).toContain('model: openai / gpt-5.5')
    expect(body).not.toContain(TRUNCATION_NOTE.trim())
  })

  it('clips a long body so the whole URL fits, and says so', () => {
    const url = buildFeedbackIssueUrl(summaryWith('word '.repeat(5_000)))
    expect(url.length).toBeLessThanOrEqual(MAX_FEEDBACK_URL_LENGTH)
    const { body } = parse(url)
    expect(body.endsWith(TRUNCATION_NOTE)).toBe(true)
    // The summary sections come first and survive the cut.
    expect(body).toContain('**Summary:** Books trains & hotels?')
  })

  it('never splits a multi-byte character when clipping', () => {
    const url = buildFeedbackIssueUrl(summaryWith('😀é'.repeat(4_000)), 3_000)
    expect(url.length).toBeLessThanOrEqual(3_000)
    // decodeURIComponent throws on a broken UTF-8 sequence.
    expect(() => parse(url)).not.toThrow()
    expect(parse(url).body).not.toContain('�')
  })

  it('uses as much of the budget as it can', () => {
    const url = buildFeedbackIssueUrl(summaryWith('x'.repeat(20_000)))
    expect(url.length).toBeGreaterThan(MAX_FEEDBACK_URL_LENGTH - 20)
  })

  it('shortens a long title and falls back when there is no summary', () => {
    const long = buildFeedbackIssueUrl(summaryWith('ok', 'y'.repeat(300)))
    expect(Array.from(parse(long).title).length).toBeLessThanOrEqual(
      'Feedback: '.length + 100,
    )

    const bare = buildSurveySummary({
      id: 'id',
      completedAt: new Date(),
      transcript: [{ role: 'user', content: 'hi' }],
      model: null,
      insightsText: null,
    })
    const { title, body } = parse(buildFeedbackIssueUrl(bare))
    expect(title).toBe('Feedback: Roo product survey')
    expect(body).toContain('model: unknown')
  })
})
