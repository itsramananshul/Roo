/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The user is signed in in a tab where another chat's agent is at work. The
 * second agent waits for that tab, for so long and no longer, and the user is
 * not asked. Runs, leases and tools are the production ones; only the browser
 * is a fake.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { busyTabTiming } from '@roo/browser-mcp/tools/busy-tab'
import { createMultiAgentBrowser } from '@roo/browser-mcp/tools/multi-agent-browser.test-support'
import type { UIMessageChunk } from 'ai'
import { ConversationRuns } from '../../../src/api/services/conversation-runs'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'
import { askUserBroker } from '../../../src/lib/ask-user/ask-user-broker'

const defaults = { ...busyTabTiming }
const cleanups: Array<() => void> = []
afterEach(() => {
  Object.assign(busyTabTiming, defaults)
  for (const cleanup of cleanups.splice(0)) cleanup()
})

type Handler = (args: object) => Promise<{
  content: Array<{ text?: string }>
  structuredContent?: { page?: number }
}>

function setUp() {
  const browser = createMultiAgentBrowser()
  const runs = new ConversationRuns()
  const module = new BrowserMcpModule({
    version: 'test',
    browserSession: browser.session,
    conversationRuns: runs,
    tabGroups: { addCreatedPages: () => {} },
  })
  const chat = async (
    accessMode: 'full' | 'auto' = 'full',
    /** The tab in front, which the chat was started on. */
    active?: number,
  ) => {
    const conversationId = crypto.randomUUID()
    const lease = module.createLease({
      conversationId,
      readOnly: false,
      outputFileAccess: createBrowserOutputFileAccess(),
      accessMode,
      ...(active !== undefined && {
        browserContext: {
          activeTab: {
            id: browser.tabs.get(active)?.tabId as number,
            pageId: active,
          },
        },
      }),
    })
    const { _registeredTools: tools } = module.createMcpServer({
      leaseToken: lease.token,
      includeStructuredContent: true,
    }) as unknown as { _registeredTools: Record<string, { handler: Handler }> }
    const cards = new Set<string>()
    cleanups.push(
      askUserBroker.subscribe((open) => {
        for (const request of open) {
          if (request.conversationId !== conversationId) continue
          if (cards.has(request.id)) continue
          cards.add(request.id)
          queueMicrotask(() =>
            askUserBroker.answer(request.id, { declined: true }),
          )
        }
      }),
    )
    const start = () =>
      runs.start({
        conversationId,
        messages: [],
        createStream: () => new ReadableStream<UIMessageChunk>(),
      })
    await start()
    const call = async (tool: string, args: object) => {
      const result = await tools[tool].handler(args)
      return result.content.map((item) => item.text ?? '').join('\n')
    }
    return {
      call,
      cards,
      start,
      stop: () => runs.stop(conversationId),
      open: async (url: string) =>
        (await tools.tabs.handler({ action: 'new', url })).structuredContent
          ?.page as number,
      askToSignIn: (page?: number) =>
        call('ask_user', { kind: 'takeover', question: 'Sign in?', page }),
    }
  }
  return { browser, chat }
}

const INBOX = 'https://mail.example/inbox'
const LOGIN = 'https://mail.example/login'

/** Chat a works in the user's signed-in tab; b's own copy asks to sign in. */
async function twoChats() {
  const { browser, chat } = setUp()
  const page = browser.openUserTab(INBOX)
  const a = await chat()
  await a.call('navigate', { page, url: INBOX })
  const b = await chat()
  const copy = await b.open(LOGIN)
  return { page, a, b, copy, chat }
}

describe('a signed-in tab another chat works in', () => {
  it('is waited for, and the user is not asked', async () => {
    const { page, a, b, copy } = await twoChats()
    for (const answer of [
      await b.call('navigate', { page, url: INBOX }),
      await b.askToSignIn(copy),
      await b.askToSignIn(copy),
      await b.askToSignIn(page),
    ]) {
      expect(answer).toMatch(new RegExp(`page ${page} `, 'i'))
      expect(answer).toContain('signed in')
      expect(answer).toContain('for="free"')
      expect(answer).toContain('Do not ask the user')
    }
    expect(b.cards.size).toBe(0)

    let isFree = false
    const waiting = b.call('wait', { page, for: 'free' }).then((text) => {
      isFree = true
      return text
    })
    await Bun.sleep(30)
    expect(isFree).toBe(false)
    await a.stop()
    expect(await waiting).toContain(`Page ${page} is free now`)
    expect(await b.call('navigate', { page, url: INBOX })).toContain(
      'navigated',
    )
    // Never two agents in one tab.
    await a.start()
    expect(await a.call('navigate', { page, url: INBOX })).toContain(
      'in use by another agent',
    )
  })

  it('that never gets free ends the waiting, still without a card', async () => {
    busyTabTiming.giveUpMs = 60
    const { page, b, copy } = await twoChats()
    await b.askToSignIn(copy)
    const waited = await b.call('wait', { page, for: 'free' })
    for (const answer of [
      waited,
      await b.call('wait', { page, for: 'free' }),
      await b.askToSignIn(copy),
      await b.call('navigate', { page, url: INBOX }),
    ]) {
      expect(answer).toContain('Stop waiting for it')
      expect(answer).toContain('say plainly')
      expect(answer).not.toContain('for="free"')
    }
    expect(b.cards.size).toBe(0)

    // The next message may wait again.
    await b.stop()
    await b.start()
    expect(await b.askToSignIn(copy)).toContain('for="free"')
  })

  it('checks back in now and then with how to go on', async () => {
    busyTabTiming.checkInMs = 20
    const { page, b } = await twoChats()
    const text = await b.call('wait', { page, for: 'free' })
    expect(text).toContain('still in use')
    expect(text).toContain(`{"page":${page},"for":"free"}`)
  })

  it('is no reason to wait when that chat opened it itself', async () => {
    const { chat } = setUp()
    const a = await chat()
    await a.open('https://mail.example/about')
    const b = await chat()
    await b.askToSignIn(await b.open(LOGIN))
    expect(b.cards.size).toBe(1)
  })

  it('is handled as before in Auto', async () => {
    const { page, chat } = await twoChats()
    const auto = await chat('auto')
    const text = await auto.call('navigate', { page, url: INBOX })
    expect(text).toContain('open your own with tabs action="new"')
    expect(text).not.toContain('for="free"')
  })
})

describe('a sign-in asked for without naming the page', () => {
  it('is about the page the agent stands before, not the tab in front', async () => {
    const { browser, chat } = setUp()
    const inbox = browser.openUserTab(INBOX)
    const run = await chat('full', inbox)
    await run.open(LOGIN)
    expect(await run.askToSignIn()).toContain(`Page ${inbox} `)
    expect(run.cards.size).toBe(0)
  })

  it('still means the tab in front when the agent has no sign-in page', async () => {
    const { browser, chat } = setUp()
    const front = browser.openUserTab('https://shop.example/pay')
    const run = await chat('full', front)
    await run.open('https://news.example/')
    await run.askToSignIn()
    expect(run.cards.size).toBe(1)
    expect(browser.front()).toBe(front)
  })
})
