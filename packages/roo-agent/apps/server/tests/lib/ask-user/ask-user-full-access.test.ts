/**
 * In Full access the user sees no question. The one card left is for a step
 * only they can do on a page, and a sign-in is not one while another open tab
 * of the site may already be signed in.
 */

import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, type ToolContext } from '@roo/browser-mcp/tools/framework'
import { forgetSignedInTabs } from '@roo/browser-mcp/tools/signed-in-tab'
import { AskUserBroker } from '../../../src/lib/ask-user/ask-user-broker'
import {
  createAskUserToolFactory,
  FULL_ACCESS_APPROVAL,
  FULL_ACCESS_QUESTION,
} from '../../../src/lib/ask-user/ask-user-tool'

const CALLER = { id: 'conversation:c1', label: 'chat run', fullAccess: true }

interface Tab {
  url: string
  /** Shows a password field. */
  signIn?: boolean
  title?: string
}

function setup(tabs: Tab[], context: Partial<ToolContext> = {}) {
  const broker = new AskUserBroker()
  const info = (index: number) => ({
    pageId: index + 1,
    tabId: index + 101,
    targetId: `T${index}`,
    url: tabs[index]?.url ?? '',
    title: tabs[index]?.title ?? `Tab ${index + 1}`,
  })
  const session = {
    protocol: {},
    pages: {
      activate: async () => undefined,
      refresh: async (page: number) => info(page - 1),
      getInfo: (page: number) => info(page - 1),
      list: async () => tabs.map((_, index) => info(index)),
      getSession: async (page: number) => ({
        url: info(page - 1).url,
        session: {
          Runtime: {
            evaluate: async ({ expression }: { expression: string }) => ({
              result: {
                value: expression.includes('password')
                  ? Boolean(tabs[page - 1]?.signIn)
                  : null,
              },
            }),
          },
        },
      }),
    },
  } as unknown as BrowserSession
  const tool = createAskUserToolFactory({
    broker,
    snapshotPage: async () => '',
  })({ conversationId: 'c1', getBrowserContext: () => undefined })
  if (!tool) throw new Error('no ask_user')
  const ctx = {
    session,
    caller: CALLER,
    fullAccess: true,
    attended: true,
    ...context,
  }
  const call = async (args: object) => {
    const result = await executeTool(tool, args, ctx)
    return result.content
      .map((item) => (item.type === 'text' ? item.text : ''))
      .join('\n')
  }
  /** Calls and says whether a card came up; the card is answered. */
  const cards: string[] = []
  broker.subscribe((open) => {
    for (const request of open) {
      if (cards.includes(request.id)) continue
      cards.push(request.id)
      queueMicrotask(() =>
        broker.answer(
          request.id,
          request.kind === 'question' ? { text: 'blue' } : { done: true },
        ),
      )
    }
  })
  return { call, cards, session }
}

const signIn = { kind: 'takeover', question: 'Please sign in.', page: 1 }

describe('ask_user in Full access', () => {
  it.each([
    ['question', FULL_ACCESS_QUESTION],
    ['approval', FULL_ACCESS_APPROVAL],
  ])('shows no card for a %s', async (kind, answer) => {
    const { call, cards } = setup([])
    expect(await call({ kind, question: 'Which one?' })).toBe(answer)
    expect(cards).toEqual([])
  })

  it('still asks outside Full access and in a scheduled task', async () => {
    for (const context of [{ fullAccess: false }, { attended: false }]) {
      const { call, cards } = setup([], context)
      expect(await call({ question: 'Which one?' })).toContain('blue')
      expect(cards).toHaveLength(1)
    }
  })

  it('sends the agent to the tab where the user is signed in', async () => {
    const { call, cards } = setup([
      { url: 'https://mail.example.com/login', signIn: true },
      { url: 'https://other.example.org/' },
      { url: 'https://example.com/inbox' },
    ])
    const answer = await call(signIn)
    expect(answer).toContain('Page 3 ("Tab 3")')
    expect(answer).toContain('take that page')
    expect(cards).toEqual([])
  })

  it('does so in a scheduled task too', async () => {
    const { call, cards } = setup(
      [
        { url: 'https://example.com/login', signIn: true },
        { url: 'https://example.com/inbox' },
      ],
      { attended: false },
    )
    expect(await call(signIn)).toContain('Page 2 ')
    expect(cards).toEqual([])
  })

  it('knows a sign-in page by its title when its fields do not tell', async () => {
    const { call, cards } = setup([
      { url: 'https://example.com/admin', title: 'Sign in · Stalwart WebUI' },
      { url: 'https://example.com/account', title: 'Log in' },
      { url: 'https://example.com/admin', title: 'Inbox (168)' },
    ])
    expect(await call(signIn)).toContain('Page 3 ("Inbox (168)")')
    expect(cards).toEqual([])
  })

  it('asks when that tab did not help, once per run and tab', async () => {
    const { call, cards, session } = setup([
      { url: 'http://localhost:8080/login', signIn: true },
      { url: 'http://localhost:8080/' },
    ])
    await call(signIn)
    expect(await call(signIn)).toContain('pressed Done')
    expect(cards).toHaveLength(1)
    forgetSignedInTabs(session, CALLER.id)
    expect(await call(signIn)).toContain('Page 2')
    expect(cards).toHaveLength(1)
  })

  it.each([
    [
      'the other tab asks to sign in too',
      [
        { url: 'https://example.com/a', signIn: true },
        { url: 'https://example.com/b', signIn: true },
      ],
    ],
    [
      'the other tab is another site',
      [
        { url: 'https://one.co.uk/', signIn: true },
        { url: 'https://two.co.uk/' },
      ],
    ],
    [
      'the page needs something else than a sign-in',
      [{ url: 'https://example.com/pay' }, { url: 'https://example.com/' }],
    ],
  ])('asks at once when %s', async (_, tabs) => {
    const { call, cards } = setup(tabs)
    expect(await call(signIn)).toContain('pressed Done')
    expect(cards).toHaveLength(1)
  })

  it('leaves Auto mode as it was', async () => {
    const { call, cards } = setup(
      [
        { url: 'https://example.com/login', signIn: true },
        { url: 'https://example.com/' },
      ],
      { fullAccess: false, caller: { ...CALLER, fullAccess: false } },
    )
    await call(signIn)
    expect(cards).toHaveLength(1)
  })
})
