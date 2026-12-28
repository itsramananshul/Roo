/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The user is asked for one thing once. A stand-in agent plays the whole
 * sign-in through the real tools of the real module and does what every tool
 * result tells it: where one says to call ask_user, it does. Only the browser
 * is a fake.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { createBrowserOutputFileAccess } from '@roo/browser-mcp/output-file'
import { BrowserMcpModule } from '../../../src/api/services/mcp/browser-mcp-module'
import {
  type AskUserAnswerInput,
  askUserBroker,
} from '../../../src/lib/ask-user/ask-user-broker'

const PAGE = 3
const ORDER_TO_ASK =
  /(?<!do not )(?:call ask_user\b|ask the user to|ask them again)/i

const captchaFrame = {
  src: 'https://www.google.com/recaptcha/api2/anchor?k=x',
  visible: true,
  solved: false,
}

/** One open sign-in page; `captcha` can be switched while it is open. */
function signInPage(captcha: boolean) {
  const state = { captcha, url: 'https://site.example/login' }
  const navigated = new Set<(params: unknown) => void>()
  const info = () => ({
    pageId: PAGE,
    tabId: 43,
    targetId: 'T1',
    url: state.url,
    title: 'Sign in',
  })
  const load = (url: string) => {
    state.url = url
    for (const listener of [...navigated]) listener({ frame: { id: 'main' } })
  }
  const Runtime = {
    evaluate: async ({ expression }: { expression: string }) => ({
      result: {
        // The look for a check, or the text `read` gives back.
        value: expression.includes('markers')
          ? {
              title: 'Sign in',
              text: 'Email Password',
              frames: state.captcha ? [captchaFrame] : [],
              markers: [],
            }
          : 'Email Password',
      },
    }),
  }
  const session = {
    protocol: {},
    onPageSessionEvent: (
      _page: number,
      _method: string,
      listener: (params: unknown) => void,
    ) => {
      navigated.add(listener)
      return () => navigated.delete(listener)
    },
    pages: {
      activate: async () => info(),
      refresh: async () => info(),
      getInfo: (page: number) => (page === PAGE ? info() : undefined),
      getTabId: () => info().tabId,
      list: async () => [info()],
      getSession: async () => ({
        url: state.url,
        session: {
          Runtime,
          Page: {
            getNavigationHistory: async () => ({
              currentIndex: 0,
              entries: [{ id: 0, url: state.url }],
            }),
          },
        },
      }),
    },
    observe: () => ({
      snapshot: async () => ({
        text: '- textbox "Email" [ref=e1]',
        refs: { byRef: new Map() },
        url: state.url,
      }),
      diff: async () => ({ changed: false, text: '', added: 0, removed: 0 }),
    }),
    input: () => ({ press: async () => undefined }),
    nav: () => ({
      goto: async (url: string) => load(url),
      reload: async () => load(state.url),
    }),
  } as unknown as BrowserSession
  return { session, state }
}

const unsubscribes: Array<() => void> = []
afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe()
})

function story(
  session: BrowserSession,
  answer: AskUserAnswerInput,
  accessMode: 'full' | 'auto' = 'full',
) {
  const conversationId = crypto.randomUUID()
  let isRunning = true
  let onEnd: ((conversationId: string, tabIds: number[]) => void) | undefined
  const module = new BrowserMcpModule({
    version: 'test',
    browserSession: session,
    conversationRuns: {
      activeRun: () =>
        isRunning
          ? ({
              conversationId,
              runId: 'run',
              startedAt: 0,
              panelsVisible: true,
              signal: new AbortController().signal,
              hasOpenToolCall: () => false,
              associateTabs: () => true,
              markWorkingTabs: () => true,
            } as never)
          : undefined,
      onRunEnded: (listener) => {
        onEnd = listener as typeof onEnd
      },
    },
    tabGroups: { addCreatedPages: () => {} },
  })
  const lease = module.createLease({
    conversationId,
    readOnly: false,
    outputFileAccess: createBrowserOutputFileAccess(),
    source: 'chat',
    accessMode,
    browserContext: { activeTab: { id: 43, url: 'https://site.example' } },
  })
  const tools = (
    module.createMcpServer({ leaseToken: lease.token }) as unknown as {
      _registeredTools: Record<
        string,
        {
          handler: (args: object) => Promise<{
            content: Array<{ text?: string }>
          }>
        }
      >
    }
  )._registeredTools

  const seen = new Set<string>()
  unsubscribes.push(
    askUserBroker.subscribe((open) => {
      for (const request of open) {
        if (request.conversationId !== conversationId) continue
        if (seen.has(request.id)) continue
        seen.add(request.id)
        queueMicrotask(() => askUserBroker.answer(request.id, answer))
      }
    }),
  )

  const texts: string[] = []
  const call = async (name: string, args: object): Promise<string> => {
    const result = await tools[name].handler(args)
    const text = result.content.map((item) => item.text ?? '').join('\n')
    texts.push(text)
    // An obedient agent; more than five times would go on for ever.
    if (ORDER_TO_ASK.test(text) && seen.size < 5) {
      await call('ask_user', {
        kind: 'takeover',
        question: 'Please sign in.',
        page: PAGE,
      })
    }
    return text
  }
  return {
    call,
    texts,
    asked: () => seen.size,
    endRun: () => {
      isRunning = false
      onEnd?.(conversationId, [])
      isRunning = true
    },
  }
}

describe('a sign-in with a check', () => {
  for (const accessMode of ['full', 'auto'] as const) {
    for (const [name, answer] of [
      ['Done while the check still shows', { done: true }],
      ["I can't", { declined: true }],
    ] as const) {
      it(`asks once in ${accessMode}: ${name}, look, act, reload, look`, async () => {
        const { session } = signInPage(true)
        const run = story(session, answer, accessMode)
        await run.call('snapshot', { page: PAGE })
        expect(run.asked()).toBe(1)

        await run.call('snapshot', { page: PAGE })
        await run.call('act', { page: PAGE, kind: 'press', key: 'Tab' })
        await run.call('navigate', { page: PAGE, action: 'reload' })
        await run.call('snapshot', { page: PAGE })
        await run.call('read', { page: PAGE })

        expect(run.asked()).toBe(1)
        expect(run.texts.at(-1)).toContain('already asked')
        if (accessMode === 'auto' && 'declined' in answer) return
        // The agent really went on in the tab.
        expect(run.texts.join('\n')).not.toMatch(/user's own tab|not yours/)
      })
    }
  }

  it('may be about a check on another site, or in the next run', async () => {
    const { session } = signInPage(true)
    const run = story(session, { done: true })
    await run.call('snapshot', { page: PAGE })
    await run.call('navigate', {
      page: PAGE,
      action: 'url',
      url: 'https://other.example/',
    })
    await run.call('snapshot', { page: PAGE })
    expect(run.asked()).toBe(2)

    run.endRun()
    await run.call('snapshot', { page: PAGE })
    expect(run.asked()).toBe(3)
  })
})
