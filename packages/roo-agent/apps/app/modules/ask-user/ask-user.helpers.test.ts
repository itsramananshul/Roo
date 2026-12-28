import { describe, expect, it } from 'bun:test'
import type { AskUserRequest } from './ask-user.api'
import {
  askUserTitle,
  buildAnswer,
  newQuestions,
  notificationButtons,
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
})

describe('buildAnswer (card buttons)', () => {
  it('question: a choice, typed text, or skip', () => {
    const q = request()
    expect(buildAnswer(q, { type: 'choice', choice: 'M' }, '')).toEqual({
      body: { choice: 'M' },
    })
    expect(
      buildAnswer(q, { type: 'choice', choice: 'M' }, ' M, but in blue '),
    ).toEqual({
      body: { choice: 'M', text: 'M, but in blue' },
    })
    expect(buildAnswer(q, { type: 'choice', choice: 'M' }, '   ')).toEqual({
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

  const buttons = (overrides: Partial<AskUserRequest>) =>
    notificationButtons(request(overrides))
  const approval: Partial<AskUserRequest> = { kind: 'approval', choices: [] }

  it('offers buttons only for answers that fit in two', () => {
    expect(buttons(approval).map((a) => a.answer)).toEqual([
      { approved: true },
      { approved: false },
    ])
    expect(buttons({ choices: ['Yes', 'No'] })).toEqual([
      { title: 'Yes', answer: { choice: 'Yes' } },
      { title: 'No', answer: { choice: 'No' } },
    ])
    expect(buttons({ choices: ['a', 'b', 'c'] })).toEqual([])
    expect(buttons({ choices: [] })).toEqual([])
    expect(buttons({ kind: 'takeover', choices: [] })).toEqual([])
  })

  it('has no answer to press when it does not show the whole question', () => {
    const open = [{ title: 'Open' }]
    const page = { pageId: 1, title: 'Mail' }
    for (const hidden of [
      { question: 'x'.repeat(81) },
      { question: 'Run this?\nrm -rf ~/Documents' },
      { closeTabs: [page] },
      { incomplete: true as const },
    ]) {
      expect(buttons({ ...approval, ...hidden })).toEqual(open)
    }
    expect(buttons({ choices: ['Yes', 'x'.repeat(21)] })).toEqual(open)
    expect(buttons({ ...approval, question: 'x'.repeat(80) })).toHaveLength(2)
  })
})

describe('runMayAsk', () => {
  it('keeps polling while the server runs the conversation, streamed here or not', () => {
    expect(runMayAsk('streaming', 'c1', [])).toBe(true)
    expect(runMayAsk('ready', 'c1', ['c1'])).toBe(true)
    expect(runMayAsk('error', 'c1', ['c1'])).toBe(true)
    expect(runMayAsk('ready', 'c1', ['c2'])).toBe(false)
    expect(runMayAsk('ready', undefined, ['c1'])).toBe(false)
    expect(runMayAsk('ready', 'c1', undefined)).toBe(false)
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
