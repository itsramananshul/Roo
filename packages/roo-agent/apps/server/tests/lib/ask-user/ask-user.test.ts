/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { createAskUserRoutes } from '../../../src/api/routes/ask-user'
import {
  AskUserBroker,
  type AskUserRequest,
  MAX_ASK_ANSWER_CHARS,
  validateAnswer,
} from '../../../src/lib/ask-user/ask-user-broker'
import {
  createAskUserToolFactory,
  formatAskUserResponse,
} from '../../../src/lib/ask-user/ask-user-tool'

/** Waits until the broker shows `count` open questions. */
async function waitForPending(
  broker: AskUserBroker,
  count = 1,
): Promise<AskUserRequest[]> {
  for (let i = 0; i < 200; i++) {
    const pending = broker.list()
    if (pending.length >= count) return pending
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('question never became pending')
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

function fakeSession() {
  const activated: number[] = []
  const pages = {
    async activate(pageId: number) {
      activated.push(pageId)
      return { pageId }
    },
    async refresh(pageId: number) {
      return {
        pageId,
        tabId: 40 + pageId,
        url: 'https://login.example/',
        title: 'Verify you are human',
      }
    },
    getInfo: () => undefined,
    getTabId: () => undefined,
    async resolveTabIds(tabIds: number[]) {
      return new Map(tabIds.map((tabId) => [tabId, tabId - 40]))
    },
    async getActive() {
      return { pageId: 9 }
    },
  }
  return {
    activated,
    session: {
      pages,
      async buildForSession() {},
    } as unknown as BrowserSession,
  }
}

function toolFor(
  broker: AskUserBroker,
  scope: Parameters<ReturnType<typeof createAskUserToolFactory>>[0] = {
    conversationId: 'conv-1',
    getBrowserContext: () => undefined,
  },
) {
  return createAskUserToolFactory({
    broker,
    snapshotPage: async (_ctx, pageId) => `\n\n[snapshot of page ${pageId}]`,
  })(scope)
}

describe('AskUserBroker lifecycle', () => {
  it('waits until answered, then forgets the question', async () => {
    const broker = new AskUserBroker()
    const seen: number[] = []
    broker.subscribe((pending) => seen.push(pending.length))
    const { request, answer } = broker.ask({
      conversationId: 'c',
      kind: 'question',
      question: 'Which size?',
      choices: ['S', 'M', 'M', ' '],
    })
    expect(request.choices).toEqual(['S', 'M'])
    expect(broker.list('c')).toHaveLength(1)
    expect(broker.list('other')).toHaveLength(0)

    expect(broker.answer(request.id, { choice: 'M' })).toEqual({ ok: true })
    expect(await answer).toEqual({ kind: 'question', answer: 'M', choice: 'M' })
    expect(broker.list()).toHaveLength(0)
    expect(seen).toEqual([1, 0])
    // A second answer (phone after panel) finds nothing to answer.
    expect(broker.answer(request.id, { choice: 'S' })).toEqual({
      ok: false,
      reason: 'not-found',
    })
  })

  it('Stop withdraws the question and rejects the wait', async () => {
    const broker = new AskUserBroker()
    const stop = new AbortController()
    const { request, answer } = broker.ask(
      { kind: 'approval', question: 'Pay $40?' },
      stop.signal,
    )
    stop.abort()
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' })
    expect(broker.list()).toHaveLength(0)
    expect(broker.answer(request.id, { approved: true }).ok).toBe(false)
  })

  it('has no timeout: an unanswered question stays open', async () => {
    const broker = new AskUserBroker()
    const { answer } = broker.ask({
      kind: 'question',
      question: 'Still there?',
    })
    const outcome = await Promise.race([
      answer.then(() => 'answered'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 30)),
    ])
    expect(outcome).toBe('waiting')
    expect(broker.list()).toHaveLength(1)
  })
})

describe('validateAnswer', () => {
  it('enforces the rules of each kind', () => {
    const question = { kind: 'question' as const, choices: ['Yes', 'No'] }
    expect(validateAnswer(question, { choice: 'Maybe' })).toEqual({
      error: 'That choice was not offered',
    })
    expect(validateAnswer(question, { text: '  ' })).toHaveProperty('error')
    expect(validateAnswer(question, { text: ' Blue ' })).toEqual({
      kind: 'question',
      answer: 'Blue',
    })
    expect(validateAnswer(question, { declined: true })).toEqual({
      kind: 'question',
      declined: true,
    })
    const approval = { kind: 'approval' as const, choices: [] }
    expect(validateAnswer(approval, { text: 'ok' })).toHaveProperty('error')
    expect(
      validateAnswer(approval, { approved: false, text: 'too much' }),
    ).toEqual({ kind: 'approval', approved: false, note: 'too much' })
    const takeover = { kind: 'takeover' as const, choices: [] }
    expect(validateAnswer(takeover, {})).toHaveProperty('error')
    expect(validateAnswer(takeover, { done: true })).toEqual({
      kind: 'takeover',
      done: true,
    })
  })
})

describe('ask_user tool', () => {
  it('says not to ask the same thing again when the user could not finish', () => {
    const text = formatAskUserResponse({
      kind: 'takeover',
      declined: true,
      note: 'needs my phone',
    })
    expect(text).toContain('The user could not finish in the tab.')
    expect(text).toContain('Do not ask for the same thing again')
    expect(text).toContain('try another way or report it')
    expect(text).toContain('Note: needs my phone')
  })

  it('returns the typed answer as the tool result', async () => {
    const broker = new AskUserBroker()
    const { session } = fakeSession()
    const running = executeTool(
      toolFor(broker),
      { question: 'Which account?', choices: ['Work', 'Personal'] },
      { session },
    )
    const [pending] = await waitForPending(broker)
    expect(pending).toMatchObject({
      conversationId: 'conv-1',
      kind: 'question',
      choices: ['Work', 'Personal'],
    })
    broker.answer(pending.id, { text: 'the shared one' })
    const result = await running
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('The user answered: the shared one')
  })

  it('passes on both the choice and the note typed next to it', () => {
    const say = (response: { answer: string; choice?: string }) =>
      formatAskUserResponse({ kind: 'question', ...response })
    expect(say({ answer: 'M', choice: 'M' })).toBe('The user chose: M')
    expect(say({ answer: 'but in blue', choice: 'M' })).toBe(
      'The user chose: M. Note: but in blue',
    )
    expect(say({ answer: 'neither' })).toBe('The user answered: neither')
  })

  it('a denial tells the agent not to proceed', async () => {
    const broker = new AskUserBroker()
    const { session } = fakeSession()
    const running = executeTool(
      toolFor(broker),
      { question: 'Submit the order?', kind: 'approval' },
      { session },
    )
    const [pending] = await waitForPending(broker)
    broker.answer(pending.id, { approved: false })
    expect(textOf(await running)).toContain('The user denied. Do not do it.')
  })

  it('takeover focuses the tab, waits for Done, then snapshots', async () => {
    const broker = new AskUserBroker()
    const { session, activated } = fakeSession()
    const running = executeTool(
      toolFor(broker, {
        conversationId: 'conv-1',
        getBrowserContext: () => ({ activeTab: { id: 43 } }),
      }),
      { question: 'Please solve the captcha', kind: 'takeover' },
      { session },
    )
    const [pending] = await waitForPending(broker)
    expect(activated).toEqual([3])
    expect(pending.page).toEqual({
      pageId: 3,
      tabId: 43,
      url: 'https://login.example/',
      title: 'Verify you are human',
    })
    broker.answer(pending.id, { done: true })
    const text = textOf(await running)
    expect(text).toContain('pressed Done')
    expect(text).toContain('[snapshot of page 3]')
  })

  it("hands over the normal tab when another chat's private window is in front", async () => {
    const broker = new AskUserBroker()
    const { session, activated } = fakeSession()
    const secret = {
      pageId: 9,
      tabId: 49,
      windowId: 2,
      isActive: true,
      isPrivate: true,
    }
    const normal = { pageId: 4, tabId: 44, windowId: 1, isActive: true }
    Object.assign(session.pages, {
      getActive: async () => secret,
      list: async () => [secret, normal],
    })
    Object.assign(session, {
      windows: { list: async () => [{ windowId: 2 }, { windowId: 1 }] },
    })
    const running = executeTool(
      toolFor(broker),
      { question: 'Please sign in', kind: 'takeover' },
      { session },
    )
    const [pending] = await waitForPending(broker)
    expect(activated).toEqual([4])
    expect(pending.page?.pageId).toBe(4)
    broker.answer(pending.id, { done: true })
    await running
  })

  it('lets a scheduled run hand a tab over and wait for the user', async () => {
    const broker = new AskUserBroker()
    const { session } = fakeSession()
    const running = executeTool(
      toolFor(broker),
      { question: 'Please solve the captcha', kind: 'takeover' },
      { session, attended: false },
    )
    const [pending] = await waitForPending(broker)
    broker.answer(pending.id, { done: true })
    expect(textOf(await running)).not.toContain('nobody')
  })

  it('Stop aborts the call and removes the card', async () => {
    const broker = new AskUserBroker()
    const { session } = fakeSession()
    const stop = new AbortController()
    const running = executeTool(
      toolFor(broker),
      { question: 'Anything else?' },
      { session, signal: stop.signal },
    )
    await waitForPending(broker)
    stop.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect(broker.list()).toHaveLength(0)
  })
})

describe('/ask-user routes', () => {
  it('lists, rejects bad answers, and resolves good ones', async () => {
    const broker = new AskUserBroker()
    const app = createAskUserRoutes({ broker })
    const { request, answer } = broker.ask({
      conversationId: 'c1',
      kind: 'approval',
      question: 'Delete 3 files?',
    })

    const listed = await app.request('/pending?conversationId=c1')
    expect(((await listed.json()) as { requests: unknown[] }).requests).toEqual(
      [expect.objectContaining({ id: request.id, kind: 'approval' })],
    )

    const post = (body: unknown, id = request.id) =>
      app.request(`/${id}/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ text: 'hmm' })).status).toBe(400)
    expect((await post({ approved: true })).status).toBe(200)
    expect(await answer).toEqual({ kind: 'approval', approved: true })
    expect((await post({ approved: true })).status).toBe(404)
  })

  it('says why an answer is too long and keeps the question open', async () => {
    const broker = new AskUserBroker()
    const app = createAskUserRoutes({ broker })
    const { request, answer } = broker.ask({
      kind: 'question',
      question: 'Paste the text',
    })
    const post = (text: string) =>
      app.request(`/${request.id}/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })

    const refused = await post('a'.repeat(MAX_ASK_ANSWER_CHARS + 1))
    expect(refused.status).toBe(400)
    // The panel shows `error` only when it is plain text.
    expect(await refused.json()).toEqual({
      error: 'Too long: an answer can have up to 4,000 characters',
    })
    expect(broker.list()).toHaveLength(1)

    const longest = 'a'.repeat(MAX_ASK_ANSWER_CHARS)
    expect((await post(longest)).status).toBe(200)
    expect(await answer).toEqual({ kind: 'question', answer: longest })
  })
})
