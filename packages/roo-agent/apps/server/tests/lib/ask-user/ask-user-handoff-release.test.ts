/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A takeover on a page showing a human-verification check makes the user its
 * solver, and navigation on that tab is refused until they answer. The lock
 * must end with the question: before this fix, a run that ended while no
 * call was waiting (a client with a call budget, between ask_user_wait
 * calls) left the tab locked, and every later run's navigation on it was
 * refused. Everything here is a fake: no browser, no UI.
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  challengeHandoffOf,
  handoffBlocksCall,
} from '@roo/browser-mcp/tools/challenge-handoff'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import { createAskUserToolFactory } from '../../../src/lib/ask-user/ask-user-tool'

const PAGE = 3

/** A page that shows a reCAPTCHA frame to the challenge probe. */
function captchaSession(): BrowserSession {
  const pageSession = {
    Runtime: {
      async evaluate() {
        return {
          result: {
            value: {
              title: 'Verify',
              text: '',
              frames: [
                {
                  src: 'https://www.google.com/recaptcha/api2/anchor?k=x',
                  visible: true,
                },
              ],
              markers: [],
            },
          },
        }
      },
    },
  }
  return {
    pages: {
      async activate(pageId: number) {
        return { pageId }
      },
      async refresh(pageId: number) {
        return { pageId, tabId: 40 + pageId, url: 'https://login.example/' }
      },
      getInfo: () => undefined,
      async getSession() {
        return { session: pageSession, url: 'https://login.example/' }
      },
    },
  } as unknown as BrowserSession
}

function loginSession(): BrowserSession {
  const pageSession = {
    Runtime: {
      async evaluate() {
        return {
          result: {
            value: { title: 'Sign in', text: '', frames: [], markers: [] },
          },
        }
      },
    },
  }
  return {
    pages: {
      async activate(pageId: number) {
        return { pageId }
      },
      async refresh(pageId: number) {
        return { pageId, tabId: 40 + pageId, url: 'https://login.example/' }
      },
      getInfo: () => undefined,
      async getSession() {
        return { session: pageSession, url: 'https://login.example/' }
      },
    },
  } as unknown as BrowserSession
}

function takeoverTool(broker: AskUserBroker, callBudgetMs?: number) {
  return createAskUserToolFactory({
    broker,
    snapshotPage: async () => '',
  })({
    conversationId: 'conv-1',
    getBrowserContext: () => undefined,
    toolCallBudgetMs: callBudgetMs,
  })
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

const navigate = { page: PAGE, url: 'https://elsewhere.example/' }

describe('takeover solver lock', () => {
  it('is released when the run ends between budgeted waits', async () => {
    const broker = new AskUserBroker()
    const session = captchaSession()
    const handedBack = await Promise.race([
      executeTool(
        takeoverTool(broker, 20),
        { question: 'Please solve the check', kind: 'takeover', page: PAGE },
        { session },
      ),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('ask_user never handed back')),
          5_000,
        ),
      ),
    ])
    expect(textOf(handedBack)).toContain('has not answered yet')
    // The user is solving: navigating the tab away is refused.
    expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()

    // The run ends while no call is waiting on the question.
    expect(broker.withdrawConversation('conv-1')).toBe(1)

    expect(challengeHandoffOf(session, PAGE)).toBeUndefined()
    expect(handoffBlocksCall(session, 'navigate', navigate)).toBeNull()
  })

  it('also locks a page handed over for a login', async () => {
    const broker = new AskUserBroker()
    const session = loginSession()
    const handedBack = await executeTool(
      takeoverTool(broker, 20),
      { question: 'Please sign in', kind: 'takeover', page: PAGE },
      { session },
    )
    expect(textOf(handedBack)).toContain('has not answered yet')
    expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()
    expect(
      handoffBlocksCall(session, 'tabs', { action: 'close', page: PAGE }),
    ).not.toBeNull()
    expect(
      handoffBlocksCall(session, 'act', { page: PAGE, kind: 'click' }),
    ).not.toBeNull()

    await broker.withdrawConversation('conv-1')

    expect(handoffBlocksCall(session, 'navigate', navigate)).toBeNull()
  })
  it('unlocks the page as soon as the user answers, before the answer is collected', async () => {
    const broker = new AskUserBroker()
    const session = loginSession()
    const handedBack = await executeTool(
      takeoverTool(broker, 20),
      { question: 'Please sign in', kind: 'takeover', page: PAGE },
      { session },
    )
    expect(textOf(handedBack)).toContain('has not answered yet')
    const question = broker.list('conv-1')[0]
    if (!question) throw new Error('question was not registered')
    expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()

    expect(broker.answer(question.id, { done: true })).toEqual({ ok: true })

    expect(handoffBlocksCall(session, 'navigate', navigate)).toBeNull()
  })

  it('survives the login loading its next page, and ends with the question', async () => {
    const endings: Array<(broker: AskUserBroker) => unknown> = [
      (broker) =>
        broker.answer(broker.list('conv-1')[0]?.id ?? '', { done: true }),
      (broker) =>
        broker.answer(broker.list('conv-1')[0]?.id ?? '', { declined: true }),
      // The run was stopped or ended.
      (broker) => broker.withdrawConversation('conv-1'),
      // This one question was dropped.
      (broker) => broker.withdraw(broker.list('conv-1')[0]?.id ?? ''),
    ]
    for (const end of endings) {
      const broker = new AskUserBroker()
      let navigated: ((params: unknown) => void) | undefined
      const session = Object.assign(loginSession(), {
        onPageSessionEvent: (
          _pageId: number,
          _method: string,
          handler: (params: unknown) => void,
        ) => {
          navigated = handler
          return () => {}
        },
      }) as BrowserSession
      await executeTool(
        takeoverTool(broker, 20),
        { question: 'Please sign in', kind: 'takeover', page: PAGE },
        { session },
      )
      expect(navigated).toBeDefined()
      navigated?.({ frame: { id: 'main' } })
      expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()
      // A script may touch any page, so it waits too.
      expect(handoffBlocksCall(session, 'run', {})).not.toBeNull()

      end(broker)

      expect(handoffBlocksCall(session, 'navigate', navigate)).toBeNull()
      expect(handoffBlocksCall(session, 'run', {})).toBeNull()
    }
  })

  it('is released when Stop withdraws a waiting takeover', async () => {
    const broker = new AskUserBroker()
    const session = captchaSession()
    const stop = new AbortController()
    const running = executeTool(
      takeoverTool(broker),
      { question: 'Please solve the check', kind: 'takeover', page: PAGE },
      { session, signal: stop.signal },
    )
    for (let i = 0; i < 200 && broker.list().length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()
    stop.abort()
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect(handoffBlocksCall(session, 'navigate', navigate)).toBeNull()
  })

  it('keeps the lock when another question about the page is answered', async () => {
    const broker = new AskUserBroker()
    const session = captchaSession()
    const tool = takeoverTool(broker)
    const takeover = executeTool(
      tool,
      { question: 'Please solve the check', kind: 'takeover', page: PAGE },
      { session },
    ).catch(() => undefined)
    while (broker.list().length === 0)
      await new Promise((r) => setTimeout(r, 2))
    const plain = executeTool(
      tool,
      { question: 'Which account?', page: PAGE },
      { session },
    )
    while (broker.list().length < 2) await new Promise((r) => setTimeout(r, 2))
    expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()
    const request = broker.list().find((entry) => entry.kind === 'question')
    if (!request) throw new Error('plain question was not registered')
    expect(broker.answer(request.id, { text: 'work' })).toEqual({ ok: true })
    await plain
    expect(handoffBlocksCall(session, 'navigate', navigate)).not.toBeNull()
    await broker.withdrawConversation('conv-1')
    await takeover
  })

  it('leaves another question about the same page alone', () => {
    const broker = new AskUserBroker()
    let released = 0
    const first = broker.register(
      { conversationId: 'a', kind: 'takeover', question: 'one' },
      Date.now(),
      { onWithdrawn: () => released++ },
    )
    broker.register({ conversationId: 'b', kind: 'question', question: 'two' })
    expect(broker.withdrawConversation('b')).toBe(1)
    expect(released).toBe(0)
    expect(broker.answer(first.id, { done: true })).toEqual({ ok: true })
    // Answered and held for collection: withdrawing now still releases once.
    broker.withdrawConversation('a')
    broker.withdrawConversation('a')
    expect(released).toBe(1)
  })
})
