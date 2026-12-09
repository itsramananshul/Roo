import { describe, expect, it } from 'bun:test'
import type { AskUserRequest } from './ask-user.api'
import {
  askUserTitle,
  buildAnswer,
  newQuestions,
  notificationFor,
  questionsForConversation,
} from './ask-user.helpers'

function request(overrides: Partial<AskUserRequest> = {}): AskUserRequest {
  return {
    id: 'q1',
    conversationId: 'conv-a',
    kind: 'question',
    question: 'Which size?',
    choices: ['S', 'M'],
    createdAt: 1,
    ...overrides,
  }
}

describe('questionsForConversation', () => {
  it("shows the conversation's own questions and unowned ones, oldest first", () => {
    const shown = questionsForConversation(
      [
        request({ id: 'later', createdAt: 5 }),
        request({ id: 'other', conversationId: 'conv-b' }),
        request({ id: 'mcp', conversationId: undefined, createdAt: 3 }),
        request({ id: 'first', createdAt: 1 }),
      ],
      'conv-a',
    )
    expect(shown.map((item) => item.id)).toEqual(['first', 'mcp', 'later'])
  })
})

describe('buildAnswer (card buttons)', () => {
  it('question: a choice, typed text, or skip', () => {
    const q = request()
    expect(buildAnswer(q, { type: 'choice', choice: 'M' }, '')).toEqual({
      body: { choice: 'M' },
    })
    expect(buildAnswer(q, { type: 'choice', choice: 'XL' }, '')).toEqual({
      error: 'That choice was not offered',
    })
    expect(buildAnswer(q, { type: 'send' }, '   ')).toEqual({
      error: 'Type an answer or pick a choice',
    })
    expect(buildAnswer(q, { type: 'send' }, ' Large please ')).toEqual({
      body: { text: 'Large please' },
    })
    expect(buildAnswer(q, { type: 'skip' }, '')).toEqual({
      body: { declined: true },
    })
  })

  it('approval: approve or deny, with an optional note', () => {
    const approval = request({ kind: 'approval', choices: [] })
    expect(buildAnswer(approval, { type: 'approve' }, '')).toEqual({
      body: { approved: true },
    })
    expect(buildAnswer(approval, { type: 'deny' }, 'too pricey')).toEqual({
      body: { approved: false, text: 'too pricey' },
    })
    expect(buildAnswer(approval, { type: 'send' }, 'x')).toHaveProperty('error')
  })

  it('takeover: Done or I cannot', () => {
    const takeover = request({ kind: 'takeover', choices: [] })
    expect(buildAnswer(takeover, { type: 'done' }, '')).toEqual({
      body: { done: true },
    })
    expect(buildAnswer(takeover, { type: 'cant' }, 'needs my phone')).toEqual({
      body: { declined: true, text: 'needs my phone' },
    })
    expect(buildAnswer(takeover, { type: 'approve' }, '')).toHaveProperty(
      'error',
    )
  })
})

describe('notifications', () => {
  it('announces only questions not seen before', () => {
    const fresh = newQuestions(
      [request({ id: 'a' }), request({ id: 'b', createdAt: 0 })],
      new Set(['a']),
    )
    expect(fresh.map((item) => item.id)).toEqual(['b'])
  })

  it('titles each kind and tells a takeover where Done is', () => {
    expect(askUserTitle('approval')).toBe('Approval needed')
    const takeover = notificationFor(
      request({ kind: 'takeover', question: 'Solve the captcha' }),
    )
    expect(takeover.title).toBe('Roo: Your turn in this tab')
    expect(takeover.message).toContain('Press Done')
    const long = notificationFor(request({ question: 'x'.repeat(500) }))
    expect(long.message.length).toBeLessThanOrEqual(180)
  })
})
