/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * After the user signs in and presses Done, the agent goes on in that very
 * tab. It used to be told the tab was the user's, opened the site in a new
 * one and asked for the sign-in again. Everything here is a fake.
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import {
  createAskUserToolFactory,
  FULL_ACCESS_APPROVAL,
} from '../../../src/lib/ask-user/ask-user-tool'

const PAGE = 3
const TAB = 43
const caller = { id: 'conversation:conv-1', label: 'run' }

function loginSession(): BrowserSession {
  const info = { pageId: PAGE, tabId: TAB, url: 'https://login.example/' }
  return {
    protocol: {},
    pages: {
      activate: async () => info,
      refresh: async () => info,
      getInfo: () => info,
      list: async () => [info],
      getSession: async () => ({
        session: {
          Runtime: {
            evaluate: async () => ({
              result: {
                value: { title: 'Sign in', text: '', frames: [], markers: [] },
              },
            }),
          },
        },
        url: info.url,
      }),
    },
  } as unknown as BrowserSession
}

function askUser(broker: AskUserBroker) {
  return createAskUserToolFactory({ broker, snapshotPage: async () => '' })({
    conversationId: 'conv-1',
    getBrowserContext: () => undefined,
  })
}

const textOf = (result: ToolResult) =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')

async function takeOver(
  session: BrowserSession,
  answer: Record<string, unknown>,
) {
  const broker = new AskUserBroker()
  const pending = executeTool(
    askUser(broker),
    { kind: 'takeover', question: 'Please sign in.', page: PAGE },
    { session, caller } as never,
  )
  while (broker.list('conv-1').length === 0) await Bun.sleep(1)
  const [request] = broker.list('conv-1')
  broker.answer(request.id, answer as never)
  return await pending
}

describe('a tab the user signed in to', () => {
  it("is the agent's again after Done, also when it had handed it off", async () => {
    const session = loginSession()
    const ownership = tabOwnershipOf(session)
    ownership.claim(TAB, caller)
    ownership.mark(TAB, caller, 'handoff')
    expect(ownership.checkDrive(TAB, caller).ok).toBe(false)

    const result = await takeOver(session, { done: true })

    expect(textOf(result)).toContain('go on in this same tab')
    expect(ownership.checkDrive(TAB, caller).ok).toBe(true)
  })

  it("stays the user's when they could not finish", async () => {
    const session = loginSession()
    await takeOver(session, { declined: true })
    expect(tabOwnershipOf(session).checkDrive(TAB, caller).ok).toBe(false)
  })
})

describe('a tab the user closes instead of answering', () => {
  it('ends the question and gives the agent a way on', async () => {
    const session = loginSession()
    const broker = new AskUserBroker()
    const ask = createAskUserToolFactory({
      broker,
      snapshotPage: async () => '',
      tabCheckMs: 2,
    })({ conversationId: 'conv-1', getBrowserContext: () => undefined })
    const pending = executeTool(
      ask,
      { kind: 'takeover', question: 'Please sign in.', page: PAGE },
      { session, caller } as never,
    )
    while (broker.list('conv-1').length === 0) await Bun.sleep(1)
    await Bun.sleep(20)
    expect(broker.list('conv-1')).toHaveLength(1)

    // A page Roo does not list (an extension's) is not a closed one.
    const [info] = await session.pages.list()
    session.pages.list = async ({ includeHidden } = {}) =>
      includeHidden ? [info] : []
    await Bun.sleep(20)
    expect(broker.list('conv-1')).toHaveLength(1)

    session.pages.list = async () => []

    expect(textOf(await pending)).toContain('closed the tab')
    expect(broker.list('conv-1')).toHaveLength(0)
  })

  it('keeps the question while the browser does not answer', async () => {
    const session = loginSession()
    session.pages.list = async () => {
      throw new Error('disconnected')
    }
    const broker = new AskUserBroker()
    const ask = createAskUserToolFactory({
      broker,
      snapshotPage: async () => '',
      tabCheckMs: 2,
    })({ conversationId: 'conv-1', getBrowserContext: () => undefined })
    const pending = executeTool(
      ask,
      { kind: 'takeover', question: 'Please sign in.', page: PAGE },
      { session, caller } as never,
    )
    while (broker.list('conv-1').length === 0) await Bun.sleep(1)
    await Bun.sleep(20)
    const [request] = broker.list('conv-1')
    expect(request).toBeDefined()
    broker.answer(request.id, { declined: true })
    await pending
  })
})

describe('approvals', () => {
  it('ask nobody in Full access', async () => {
    const broker = new AskUserBroker()
    const result = await executeTool(
      askUser(broker),
      { kind: 'approval', question: 'May I turn it on?' },
      { session: loginSession(), caller, fullAccess: true } as never,
    )
    expect(textOf(result)).toBe(FULL_ACCESS_APPROVAL)
    expect(broker.list('conv-1')).toHaveLength(0)
  })
})
