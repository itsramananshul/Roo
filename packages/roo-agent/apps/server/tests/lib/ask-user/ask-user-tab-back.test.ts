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
import {
  challengeHandoffOf,
  handoffBlocksCall,
} from '@roo/browser-mcp/tools/challenge-handoff'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import {
  createAskUserToolFactory,
  FULL_ACCESS_APPROVAL,
} from '../../../src/lib/ask-user/ask-user-tool'

const PAGE = 3
const TAB = 43
const caller = { id: 'conversation:conv-1', label: 'run' }

function loginSession(
  info = { pageId: PAGE, tabId: TAB, url: 'https://login.example/' },
  hasForm = false,
): BrowserSession {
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
            evaluate: async ({ expression }: { expression: string }) => ({
              result: {
                value: expression.includes('markers')
                  ? { title: 'Sign in', text: '', frames: [], markers: [] }
                  : hasForm,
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

  it('is not called solved, and the agent hears that the form is still there', async () => {
    const info = { pageId: PAGE, tabId: TAB, url: 'https://login.example/' }
    const still = textOf(
      await takeOver(loginSession(info, true), { done: true }),
    )
    expect(still).toContain('sign-in form is still showing')
    expect(still).toContain('go on if you can')
    expect(still).toContain('Do not ask for the same thing again')

    const gone = textOf(await takeOver(loginSession(info), { done: true }))
    expect(gone).not.toContain('sign-in form')
    for (const text of [still, gone]) expect(text).not.toContain('solved')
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

  for (const isKnown of [true, false]) {
    it(`leaves no lock behind, with ${isKnown ? 'a' : 'no'} known tab id`, async () => {
      const session = loginSession()
      if (!isKnown) {
        session.pages.refresh = async () => undefined
        session.pages.getInfo = () => undefined
      }
      const pending = executeTool(
        createAskUserToolFactory({
          broker: new AskUserBroker(),
          snapshotPage: async () => '',
          tabCheckMs: 2,
        })({ conversationId: 'conv-1', getBrowserContext: () => undefined }),
        { kind: 'takeover', question: 'Please sign in.', page: PAGE },
        { session, caller } as never,
      )
      await Bun.sleep(20)
      expect(handoffBlocksCall(session, 'act', { page: PAGE })).not.toBeNull()

      session.pages.list = async () => []
      const text = await Promise.race([
        pending.then(textOf),
        Bun.sleep(200).then(() => 'still open'),
      ])
      expect(text).toContain('closed the tab')
      expect(challengeHandoffOf(session, PAGE)).toBeUndefined()
      expect(handoffBlocksCall(session, 'act', { page: PAGE })).toBeNull()
    })
  }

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

describe('a tab the browser gives a new id during the sign-in', () => {
  for (const [name, newPage] of [
    ['with a new page id', 9],
    ['with the same page id', PAGE],
  ] as const) {
    it(`keeps the card, the lock and the way back, ${name}`, async () => {
      const info = { pageId: PAGE, tabId: TAB, url: 'https://login.example/' }
      const session = loginSession(info)
      const broker = new AskUserBroker()
      const ask = createAskUserToolFactory({
        broker,
        snapshotPage: async (_ctx, page) => `\nsnapshot of ${page}`,
        tabCheckMs: 2,
      })({ conversationId: 'conv-1', getBrowserContext: () => undefined })
      const ownership = tabOwnershipOf(session)
      ownership.claim(TAB, caller)
      const pending = executeTool(
        ask,
        { kind: 'takeover', question: 'Please sign in.', page: PAGE },
        { session, caller } as never,
      )
      while (broker.list('conv-1').length === 0) await Bun.sleep(1)
      const [{ id }] = broker.list('conv-1')

      // Twice, since a tab can be put to sleep more than once.
      for (const tabId of [77, 78]) {
        const from = info.tabId
        Object.assign(info, { pageId: newPage, tabId })
        ownership.replaceTab(from, tabId)
        await Bun.sleep(20)
      }

      expect(broker.list('conv-1')).toMatchObject([
        { id, page: { pageId: newPage, tabId: 78 } },
      ])
      expect(handoffBlocksCall(session, 'act', { page: newPage })).toContain(
        'the user is',
      )

      broker.answer(id, { done: true })
      const text = textOf(await pending)
      expect(text).toContain(`Page ${newPage} is yours again`)
      expect(text).toContain(`snapshot of ${newPage}`)
      expect(handoffBlocksCall(session, 'act', { page: newPage })).toBeNull()
      expect(ownership.checkDrive(78, caller).ok).toBe(true)
      if (newPage !== PAGE) {
        expect(challengeHandoffOf(session, PAGE)).toBeUndefined()
      }
    })
  }

  it('still notices when the user closes it afterwards', async () => {
    const info = { pageId: PAGE, tabId: TAB, url: 'https://login.example/' }
    const session = loginSession(info)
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
    Object.assign(info, { pageId: 9, tabId: 77 })
    tabOwnershipOf(session).replaceTab(TAB, 77)
    await Bun.sleep(20)
    session.pages.list = async () => []

    expect(textOf(await pending)).toContain('closed the tab')
    expect(handoffBlocksCall(session, 'act', { page: 9 })).toBeNull()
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
