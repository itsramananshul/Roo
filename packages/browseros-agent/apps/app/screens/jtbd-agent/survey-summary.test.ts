import { describe, expect, it } from 'bun:test'
import {
  buildSurveySummary,
  parseSurveyInsights,
  surveySummaryTitle,
  surveySummaryToMarkdown,
} from './survey-summary'

const transcript = [
  { role: 'assistant' as const, content: 'What did you last use Roo for?' },
  { role: 'user' as const, content: '  Booking trains  ' },
  { role: 'assistant' as const, content: '' },
  { role: 'assistant' as const, content: 'What did you use before?' },
  { role: 'user' as const, content: 'A travel agent site' },
]

const insightsJson = JSON.stringify({
  job: 'Book train tickets without clicking through forms',
  trigger: 'A long trip',
  previousSolution: 'A travel agent site',
  whatWorks: ['Fills forms', '', 42],
  frustrations: ['Slow on checkout'],
  tenXIdeas: ['Remember my seat preference'],
  quotes: ['a', 'b', 'c', 'd'],
  oneLineSummary: 'Uses Roo to book trains',
})

describe('parseSurveyInsights', () => {
  it('reads JSON wrapped in a fence or surrounded by prose', () => {
    const fenced = `Here you go:\n\`\`\`json\n${insightsJson}\n\`\`\``
    const insights = parseSurveyInsights(fenced)
    expect(insights?.job).toBe(
      'Book train tickets without clicking through forms',
    )
    // Non-strings and blanks are dropped; quotes are capped at three.
    expect(insights?.whatWorks).toEqual(['Fills forms'])
    expect(insights?.quotes).toEqual(['a', 'b', 'c'])
  })

  it('treats unreadable or empty output as no summary', () => {
    expect(parseSurveyInsights('no json here')).toBeNull()
    expect(parseSurveyInsights('{ not json }')).toBeNull()
    expect(parseSurveyInsights('[1,2]')).toBeNull()
    expect(
      parseSurveyInsights('{"job":"","whatWorks":[],"quotes":[""]}'),
    ).toBeNull()
  })

  it('fills fields the model left out with empty values, never invented ones', () => {
    expect(parseSurveyInsights('{"job":"Research"}')).toEqual({
      job: 'Research',
      trigger: '',
      previousSolution: '',
      whatWorks: [],
      frustrations: [],
      tenXIdeas: [],
      quotes: [],
      oneLineSummary: '',
    })
  })
})

describe('buildSurveySummary', () => {
  const completedAt = new Date('2026-12-09T10:00:00Z')

  it('combines the transcript and the model summary', () => {
    const summary = buildSurveySummary({
      id: 's1',
      completedAt,
      transcript,
      model: { provider: 'openai', model: 'gpt-5.5' },
      insightsText: insightsJson,
    })
    expect(summary).toMatchObject({
      version: 1,
      id: 's1',
      completedAt: '2026-12-09T10:00:00.000Z',
      model: { provider: 'openai', model: 'gpt-5.5' },
      questionsAnswered: 2,
    })
    expect(summary.insightsError).toBeUndefined()
    // Empty turns are dropped and text is trimmed.
    expect(summary.transcript).toHaveLength(4)
    expect(summary.transcript[1]?.content).toBe('Booking trains')
    expect(surveySummaryTitle(summary)).toBe('Uses Roo to book trains')
  })

  it('keeps the answers when the model summary failed', () => {
    const summary = buildSurveySummary({
      id: 's2',
      completedAt,
      transcript,
      model: null,
      insightsText: null,
      insightsError: 'quota exceeded',
    })
    expect(summary.insights).toBeNull()
    expect(summary.insightsError).toBe('quota exceeded')
    expect(summary.transcript).toHaveLength(4)
    expect(surveySummaryTitle(summary)).toBe('Roo product survey')

    const markdown = surveySummaryToMarkdown(summary)
    expect(markdown).toContain('No model summary is available (quota exceeded)')
    expect(markdown).toContain('**User:** Booking trains')
  })

  it('says when the model summary could not be read', () => {
    const summary = buildSurveySummary({
      id: 's3',
      completedAt,
      transcript,
      model: null,
      insightsText: 'sorry, no',
    })
    expect(summary.insightsError).toBe('The model summary could not be read')
  })

  it('renders every section in Markdown', () => {
    const markdown = surveySummaryToMarkdown(
      buildSurveySummary({
        id: 's4',
        completedAt,
        transcript,
        model: { provider: 'openai', model: 'gpt-5.5' },
        insightsText: insightsJson,
      }),
    )
    expect(markdown.startsWith('# Roo product survey')).toBe(true)
    expect(markdown).toMatch(/model openai \/ gpt-5\.5 · 2 answers/)
    expect(markdown).toContain('**Summary:** Uses Roo to book trains')
    expect(markdown).toContain('## Before Roo\n\nA travel agent site')
    expect(markdown).toContain('## Frustrations\n\n- Slow on checkout')
    expect(markdown).toContain(
      '## What would make Roo 10x better\n\n- Remember my seat preference',
    )
    expect(markdown).toContain('> a\n>\n> b')
    expect(markdown).toContain('## Transcript')
    expect(markdown).toContain('**Interviewer:** What did you use before?')
  })
})
