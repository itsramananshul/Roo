import { describe, expect, it } from 'bun:test'
import type { AskUserRequest } from './ask-user.api'
import {
  askUserTitle,
  buildAnswer,
  newQuestions,
  notificationAnswers,
  notificationFor,
  questionsForConversation,
  revealQuestion,
  runMayAsk,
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

  it("shows a scheduled run's question, whose conversation no panel has open", () => {
    const task = request({
      id: 'task',
      conversationId: 'conv-task',
      unattended: true,
    })
    for (const open of ['conv-a', undefined]) {
      expect(questionsForConversation([task], open)).toEqual([task])
    }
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
    expect(takeover.title).toBe('Roo needs you in a tab')
    expect(takeover.message).toContain('press Done')
    const long = notificationFor(request({ question: 'x'.repeat(500) }))
    expect(long.message.length).toBeLessThanOrEqual(180)
    expect(long.message).toEndWith('Click to answer in Roo.')
  })

  it('says where to answer', () => {
    const asked = notificationFor(request({ question: 'Which file?' }))
    expect(asked.title).toBe('Roo needs your answer')
    expect(asked.message).toBe('Which file?\nClick to answer in Roo.')
  })

  it('offers buttons only for answers that fit in two', () => {
    expect(
      notificationAnswers({ kind: 'approval', choices: [] }).map(
        (a) => a.answer,
      ),
    ).toEqual([{ approved: true }, { approved: false }])
    expect(
      notificationAnswers({ kind: 'question', choices: ['Yes', 'No'] }),
    ).toEqual([
      { title: 'Yes', answer: { choice: 'Yes' } },
      { title: 'No', answer: { choice: 'No' } },
    ])
    expect(
      notificationAnswers({ kind: 'question', choices: ['a', 'b', 'c'] }),
    ).toEqual([])
    expect(notificationAnswers({ kind: 'question', choices: [] })).toEqual([])
    expect(notificationAnswers({ kind: 'takeover', choices: [] })).toEqual([])
  })
})

describe('runMayAsk', () => {
  it('keeps polling while the server runs anything, streamed here or not', () => {
    expect(runMayAsk('streaming', [])).toBe(true)
    expect(runMayAsk('ready', ['c1'])).toBe(true)
    expect(runMayAsk('error', ['c1'])).toBe(true)
    expect(runMayAsk('ready', [])).toBe(false)
    expect(runMayAsk('ready', undefined)).toBe(false)
  })
})

describe('revealQuestion', () => {
  function deps(tabs: Record<number, number>, active?: number) {
    const calls: string[] = []
    return {
      calls,
      deps: {
        getTab: async (tabId: number) => {
          if (!(tabId in tabs)) throw new Error('No tab with id')
          return { id: tabId, windowId: tabs[tabId] }
        },
        activeTab: async () =>
          active === undefined ? undefined : { id: active, windowId: 9 },
        activateTab: async (tabId: number) => {
          calls.push(`activate ${tabId}`)
        },
        focusWindow: async (windowId: number) => {
          calls.push(`focus window ${windowId}`)
        },
        openPanel: async (target: { tabId: number; windowId: number }) => {
          calls.push(`panel ${target.tabId}`)
        },
      },
    }
  }

  it("focuses the panel tab's window and opens its side panel", async () => {
    const { calls, deps: d } = deps({ 5: 2, 7: 3 })
    expect(await revealQuestion([5, 7], d)).toBe(5)
    expect(calls).toEqual(['activate 5', 'focus window 2', 'panel 5'])
  })

  it('skips a closed tab and falls back to the active one', async () => {
    const closed = deps({ 7: 3 })
    expect(await revealQuestion([5, 7], closed.deps)).toBe(7)
    const none = deps({}, 11)
    expect(await revealQuestion([undefined, 5], none.deps)).toBe(11)
    expect(none.calls).toEqual(['activate 11', 'focus window 9', 'panel 11'])
  })
})
