/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { executeTool, type ToolResult } from '@roo/browser-mcp/tools/framework'
import { tabs } from '@roo/browser-mcp/tools/tabs'
import {
  AskUserBroker,
  type AskUserRequest,
} from '../../../src/lib/ask-user/ask-user-broker'
import { createAskUserToolFactory } from '../../../src/lib/ask-user/ask-user-tool'

/**
 * "Close my tabs": the user's own tabs are closed only after one ask_user
 * approval that lists them, and only the listed ones, by the asking agent.
 */

async function waitForPending(broker: AskUserBroker): Promise<AskUserRequest> {
  for (let i = 0; i < 200; i++) {
    const [pending] = broker.list()
    if (pending) return pending
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error('question never became pending')
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')
}

/** Five user tabs (pages 1-5, tab ids 101-105). */
function fakeBrowser() {
  const pages = new Map(
    [1, 2, 3, 4, 5].map((pageId) => [
      pageId,
      {
        pageId,
        tabId: 100 + pageId,
        targetId: `t${pageId}`,
        url: `https://site${pageId}.test/`,
        title: `Site ${pageId}`,
      },
    ]),
  )
  const closed: number[] = []
  const session = {
    protocol: {},
    pages: {
      getInfo: (pageId: number) => pages.get(pageId),
      getTabId: (pageId: number) => pages.get(pageId)?.tabId,
      list: async () => [...pages.values()],
      close: async (pageId: number) => {
        pages.delete(pageId)
        closed.push(pageId)
      },
      getSession: async () => {
        throw new Error('no CDP in this test')
      },
    },
  } as unknown as BrowserSession
  return { session, closed, pages }
}

const run = { id: 'conversation:a', label: 'chat run' }
const otherRun = { id: 'conversation:b', label: 'other run' }

function askTool(broker: AskUserBroker) {
  return createAskUserToolFactory({ broker })({
    conversationId: 'a',
    getBrowserContext: () => undefined,
  })
}

describe('closing the user tabs after their approval', () => {
  it('lists the tabs on the card, then closes exactly those once approved', async () => {
    const broker = new AskUserBroker()
    const { session, closed } = fakeBrowser()
    const ctx = { session, caller: run }

    const before = await executeTool(tabs, { action: 'close', page: 1 }, ctx)
    expect(before.isError).toBe(true)
    expect(textOf(before)).toContain('close_pages')

    const asking = executeTool(
      askTool(broker),
      {
        question: 'Close these tabs?',
        kind: 'approval',
        close_pages: [1, 2, 3],
      },
      ctx,
    )
    const card = await waitForPending(broker)
    expect(card.closeTabs?.map((tab) => tab.title)).toEqual([
      'Site 1',
      'Site 2',
      'Site 3',
    ])
    broker.answer(card.id, { approved: true })
    const answer = textOf(await asking)
    expect(answer).toContain('The user approved.')
    expect(answer).toContain('pages=[1, 2, 3]')

    // Page 4 was not on the card, so it stays open.
    const result = await executeTool(
      tabs,
      { action: 'close', pages: [1, 2, 3, 4] },
      ctx,
    )
    expect(closed).toEqual([1, 2, 3])
    expect(textOf(result)).toContain('closed pages 1, 2, 3')
    expect(textOf(result)).toContain("Page 4 is the user's own tab")
  })

  it('closes nothing when the user denies', async () => {
    const broker = new AskUserBroker()
    const { session, closed } = fakeBrowser()
    const ctx = { session, caller: run }
    const asking = executeTool(
      askTool(broker),
      { question: 'Close tab 1?', kind: 'approval', close_pages: [1] },
      ctx,
    )
    broker.answer((await waitForPending(broker)).id, { approved: false })
    expect(textOf(await asking)).toContain('The user denied.')
    const result = await executeTool(tabs, { action: 'close', page: 1 }, ctx)
    expect(result.isError).toBe(true)
    expect(closed).toEqual([])
  })

  it('an approval is one close, for the agent that asked only', async () => {
    const { session, closed } = fakeBrowser()
    const ownership = tabOwnershipOf(session)
    ownership.grantClose([101], run.id)
    const other = await executeTool(
      tabs,
      { action: 'close', page: 1 },
      { session, caller: otherRun },
    )
    expect(other.isError).toBe(true)
    expect(ownership.takeCloseGrant(101, run)).toBe(true)
    expect(ownership.takeCloseGrant(101, run)).toBe(false)
    expect(closed).toEqual([])
  })

  it('asks again after the approved tab shows another address', async () => {
    const broker = new AskUserBroker()
    const { session, closed, pages } = fakeBrowser()
    const ctx = { session, caller: run }
    const asking = executeTool(
      askTool(broker),
      { question: 'Close tab 1?', kind: 'approval', close_pages: [1] },
      ctx,
    )
    broker.answer((await waitForPending(broker)).id, { approved: true })
    await asking

    const page = pages.get(1)
    if (!page) throw new Error('missing page')
    page.url = 'https://site1.test/half-written-letter'
    const refused = await executeTool(tabs, { action: 'close', page: 1 }, ctx)
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain("user's own tab")
    expect(closed).toEqual([])
  })

  it('asks again once the run that approved closing is over', async () => {
    const broker = new AskUserBroker()
    const { session, closed } = fakeBrowser()
    const ctx = { session, caller: run }
    let activeRun: { startedAt: number; isBusy: () => boolean } = {
      startedAt: 1,
      isBusy: () => false,
    }
    tabOwnershipOf(session).setLivenessProbe((id) =>
      id === run.id ? { ...activeRun } : true,
    )
    const asking = executeTool(
      askTool(broker),
      { question: 'Close tab 1?', kind: 'approval', close_pages: [1] },
      ctx,
    )
    broker.answer((await waitForPending(broker)).id, { approved: true })
    await asking

    activeRun = { startedAt: 2, isBusy: () => false }
    const refused = await executeTool(tabs, { action: 'close', page: 1 }, ctx)
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain("user's own tab")
    expect(closed).toEqual([])
  })

  it("refuses to list another agent's tab or a non-approval question", async () => {
    const broker = new AskUserBroker()
    const { session } = fakeBrowser()
    tabOwnershipOf(session).claim(105, otherRun)
    const ctx = { session, caller: run }
    const foreign = await executeTool(
      askTool(broker),
      { question: 'Close?', kind: 'approval', close_pages: [5] },
      ctx,
    )
    expect(foreign.isError).toBe(true)
    expect(textOf(foreign)).toContain('another agent')
    const wrongKind = await executeTool(
      askTool(broker),
      { question: 'Close?', kind: 'question', close_pages: [1] },
      ctx,
    )
    expect(wrongKind.isError).toBe(true)
    expect(broker.list()).toHaveLength(0)
  })
})
