/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import {
  createAskUserToolFactory,
  createAskUserWaitToolFactory,
} from '../../../src/lib/ask-user/ask-user-tool'

// A client that abandons calls after a fixed time (Codex: 300 s) gets a
// budget; these tests use a few milliseconds so the hand-back is observable.
const BUDGET_MS = 20

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

const session = {
  pages: {},
  async buildForSession() {},
} as unknown as BrowserSession

function tools(broker: AskUserBroker, toolCallBudgetMs?: number) {
  const scope = {
    conversationId: 'conv-1',
    getBrowserContext: () => undefined,
    ...(toolCallBudgetMs !== undefined && { toolCallBudgetMs }),
  }
  return {
    ask: createAskUserToolFactory({ broker })(scope),
    wait: createAskUserWaitToolFactory({ broker })(scope),
  }
}

function stillWaitingId(result: ToolResult): string {
  const id = (result.structuredContent as { requestId?: string } | undefined)
    ?.requestId
  if (!id) throw new Error('expected a still-waiting result with an id')
  return id
}

describe('AskUserBroker.wait with a budget', () => {
  it('hands back before the budget and keeps the question open', async () => {
    const broker = new AskUserBroker()
    const request = broker.register({ kind: 'question', question: 'Which?' })
    expect(await broker.wait(request.id, { budgetMs: BUDGET_MS })).toEqual({
      status: 'waiting',
    })
    expect(broker.list().map((open) => open.id)).toEqual([request.id])

    const next = broker.wait(request.id, { budgetMs: 10_000 })
    broker.answer(request.id, { text: 'Work' })
    expect(await next).toEqual({
      status: 'answered',
      response: { kind: 'question', answer: 'Work' },
    })
    expect(broker.get(request.id)).toBeUndefined()
  })

  it('holds an answer given between calls for the next wait', async () => {
    const broker = new AskUserBroker()
    const request = broker.register({ kind: 'approval', question: 'Pay?' })
    await broker.wait(request.id, { budgetMs: BUDGET_MS })
    expect(broker.answer(request.id, { approved: true })).toEqual({ ok: true })
    // Answered: gone from every surface, but not yet collected.
    expect(broker.list()).toHaveLength(0)
    expect(broker.answer(request.id, { approved: false })).toEqual({
      ok: false,
      reason: 'not-found',
    })
    expect(await broker.wait(request.id)).toEqual({
      status: 'answered',
      response: { kind: 'approval', approved: true },
    })
    expect(broker.get(request.id)).toBeUndefined()
  })

  it('Stop during a continuation withdraws the question', async () => {
    const broker = new AskUserBroker()
    const request = broker.register({ kind: 'question', question: 'Which?' })
    await broker.wait(request.id, { budgetMs: BUDGET_MS })
    const stop = new AbortController()
    const waiting = broker.wait(request.id, { signal: stop.signal })
    stop.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(broker.list()).toHaveLength(0)
  })

  it('an expired budget does not withdraw on a later abort of that call', async () => {
    const broker = new AskUserBroker()
    const request = broker.register({ kind: 'question', question: 'Which?' })
    const first = new AbortController()
    await broker.wait(request.id, { signal: first.signal, budgetMs: BUDGET_MS })
    first.abort()
    expect(broker.list().map((open) => open.id)).toEqual([request.id])
  })
})

describe('a question of a client outside Roo that is gone', () => {
  const GONE_MS = 40

  it('ends once nobody has waited for it for a while', async () => {
    const broker = new AskUserBroker(GONE_MS)
    let released = 0
    const request = broker.register(
      { kind: 'takeover', question: 'Sign in' },
      Date.now(),
      { onWithdrawn: () => released++ },
    )
    // Still there for as long as the client keeps coming back.
    for (let i = 0; i < 4; i++) {
      await broker.wait(request.id, { budgetMs: BUDGET_MS })
    }
    expect(broker.list()).toHaveLength(1)

    await Bun.sleep(GONE_MS * 2)
    expect(broker.list()).toHaveLength(0)
    expect(released).toBe(1)
  })

  it('is forgotten too when it was answered but never collected', async () => {
    const broker = new AskUserBroker(GONE_MS)
    const request = broker.register({ kind: 'question', question: 'Which?' })
    await broker.wait(request.id, { budgetMs: BUDGET_MS })
    broker.answer(request.id, { text: 'Work' })
    await Bun.sleep(GONE_MS * 2)
    expect(broker.get(request.id)).toBeUndefined()
  })

  it('stays when it belongs to a chat, whose run ends it', async () => {
    const broker = new AskUserBroker(GONE_MS)
    const request = broker.register({
      conversationId: 'conv-1',
      kind: 'question',
      question: 'Which?',
    })
    await broker.wait(request.id, { budgetMs: BUDGET_MS })
    await Bun.sleep(GONE_MS * 2)
    expect(broker.list()).toHaveLength(1)
  })
})

describe('ask_user and ask_user_wait under a call budget', () => {
  it('ask_user says to keep waiting; ask_user_wait returns the answer', async () => {
    const broker = new AskUserBroker()
    const { ask, wait } = tools(broker, BUDGET_MS)

    const first = await executeTool(
      ask,
      { question: 'Which account?' },
      {
        session,
      },
    )
    expect(first.isError).toBeFalsy()
    const id = stillWaitingId(first)
    expect(textOf(first)).toContain(`ask_user_wait with id "${id}"`)
    expect(broker.list().map((open) => open.id)).toEqual([id])

    // Nobody answered within the budget: hand back again.
    const second = await executeTool(wait, { id }, { session })
    expect(stillWaitingId(second)).toBe(id)

    broker.answer(id, { text: 'Personal' })
    const third = await executeTool(wait, { id }, { session })
    expect(textOf(third)).toContain('The user answered: Personal')
    expect(broker.get(id)).toBeUndefined()
  })

  it('without a budget ask_user waits for the answer as before', async () => {
    const broker = new AskUserBroker()
    const { ask } = tools(broker)
    const running = executeTool(ask, { question: 'Which?' }, { session })
    await new Promise((resolve) => setTimeout(resolve, BUDGET_MS * 3))
    const [open] = broker.list()
    if (!open) throw new Error('question never became pending')
    broker.answer(open.id, { text: 'Work' })
    expect(textOf(await running)).toContain('The user answered: Work')
  })

  it('ask_user_wait refuses ids from another conversation or unknown ids', async () => {
    const broker = new AskUserBroker()
    const other = broker.register({
      conversationId: 'conv-2',
      kind: 'question',
      question: 'Not yours',
    })
    const { wait } = tools(broker, BUDGET_MS)
    const foreign = await executeTool(wait, { id: other.id }, { session })
    expect(foreign.isError).toBe(true)
    const unknown = await executeTool(wait, { id: 'nope' }, { session })
    expect(unknown.isError).toBe(true)
    expect(broker.list().map((open) => open.id)).toEqual([other.id])
  })
})
