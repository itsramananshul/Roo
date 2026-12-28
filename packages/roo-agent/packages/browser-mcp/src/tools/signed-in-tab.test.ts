/**
 * Finding the tab where the user is signed in. Runs the real page registry,
 * page tracker and tools over a fake CDP connection.
 */
import { describe, expect, it } from 'bun:test'
import { PageGoneError } from '@roo/browser-core/backends/cdp'
import type { CdpConnection } from '@roo/browser-core/core/connection'
import { BrowserSession } from '@roo/browser-core/core/session'
import type { TabCaller } from '@roo/browser-core/core/tab-ownership'
import { executeTool, type ToolContext } from './framework'
import { otherSignedInTab } from './signed-in-tab'
import { tabs } from './tabs'

const caller: TabCaller = {
  id: 'conversation:a',
  label: 'run a',
  fullAccess: true,
}

interface FakeTab {
  url: string
  title?: string
  /** Shows a sign-in form. */
  form?: boolean
  /** Put to sleep by the browser: it has no page until it is loaded again. */
  asleep?: boolean
  windowId?: number
  isPrivate?: boolean
}

function fakeBrowser(redirects: Record<string, FakeTab> = {}) {
  const open = new Map<number, FakeTab>()
  const woken: number[] = []
  const handlers = new Map<string, Array<(p: unknown, sid: string) => void>>()
  let nextTab = 11
  const info = (tabId: number) => {
    const tab = open.get(tabId)
    if (!tab) throw new Error('CDP error: No tab with given id')
    return {
      targetId: `T${tabId}`,
      tabId,
      url: tab.url,
      title: tab.title ?? '',
      isActive: false,
      isLoading: false,
      loadProgress: 1,
      isPinned: false,
      windowId: tab.windowId ?? 1,
      browserContextId: 'C1',
      // The browser names no profile for a private window.
      ...(!tab.isPrivate && { browserProfileId: 'P1' }),
    }
  }
  const command = async (tabId: number, method: string, params: unknown) => {
    const tab = open.get(tabId)
    if (method === 'getFrameTree') {
      return { frameTree: { frame: { id: `T${tabId}`, url: '' } } }
    }
    if (method === 'getNavigationHistory') {
      return { currentIndex: 0, entries: [{ id: 1, url: tab?.url }] }
    }
    if (method === 'navigateToHistoryEntry' && tab) {
      woken.push(tabId)
      tab.asleep = false
      return {}
    }
    if (tab?.asleep) throw new PageGoneError('crashed', method)
    if (method === 'getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }
    }
    if (method !== 'evaluate') return {}
    const { expression } = params as { expression: string }
    if (expression.includes('password')) {
      return { result: { value: tab?.form === true } }
    }
    if (expression.includes('readyState')) {
      return { result: { value: { readyState: 'complete', url: tab?.url } } }
    }
    return { result: { value: null } }
  }
  const session = (sid: string) =>
    new Proxy(
      {},
      {
        get: () =>
          new Proxy(
            {},
            {
              get: (_, method) =>
                method === 'on'
                  ? () => () => {}
                  : (params: unknown) =>
                      command(Number(sid.slice(3)), String(method), params),
            },
          ),
      },
    )
  const connection = {
    Browser: {
      getTabs: async () => ({ tabs: [...open.keys()].map(info) }),
      getTabInfo: async ({ tabId }: { tabId: number }) => ({
        tab: info(tabId),
      }),
      createTab: async ({ url }: { url: string }) => {
        const tabId = nextTab++
        open.set(tabId, redirects[url] ?? { url })
        return { tab: info(tabId) }
      },
    },
    Target: {
      on: () => () => {},
      setDiscoverTargets: async () => ({}),
      attachToTarget: async ({ targetId }: { targetId: string }) => ({
        sessionId: `S-${targetId}`,
      }),
    },
    session,
    rawSend: async () => ({}),
    isConnected: () => true,
    connectionEpoch: () => 0,
    onSessionEvent: (event: string, h: (p: unknown, sid: string) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h])
      return () => {}
    },
  } as unknown as CdpConnection
  const browser = new BrowserSession(connection)
  const ctx: ToolContext = { session: browser, caller, fullAccess: true }
  return {
    open,
    woken,
    ctx,
    openPage: async (url: string) => {
      const opened = await executeTool(tabs, { action: 'new', url }, ctx)
      return (opened.structuredContent as { page: number }).page
    },
    /** The page in `tabId` starts to go to `url`, and lands on `tab`. */
    go: (tabId: number, url: string, tab: FakeTab) => {
      for (const h of handlers.get('Page.frameStartedNavigating') ?? []) {
        h(
          {
            frameId: `T${tabId}`,
            url,
            navigationType: 'differentDocument',
          },
          `S-T${tabId}`,
        )
      }
      open.set(tabId, tab)
    },
    find: async (page: number) => (await otherSignedInTab(ctx, page))?.url,
  }
}

const MAIL = 'https://outlook.office.example/mail/'
const LOGIN: FakeTab = {
  url: 'https://login.microsoftonline.example/common/oauth2/authorize?x=1',
  title: 'Sign in to your account',
  form: true,
}

describe('a sign-in page on another domain than its site', () => {
  it('finds the tab of the site the agent opened', async () => {
    const b = fakeBrowser({ [MAIL]: LOGIN })
    b.open.set(5, { url: 'https://news.example/' })
    b.open.set(6, { url: 'https://outlook.office.example/mail/inbox' })
    const page = await b.openPage(MAIL)
    expect(await b.find(page)).toBe('https://outlook.office.example/mail/inbox')
  })

  it('goes by where the tab was sent last, past the sign-in pages', async () => {
    const b = fakeBrowser()
    b.open.set(5, { url: 'https://search.example/?q=mail' })
    b.open.set(6, { url: 'https://outlook.office.example/mail/inbox' })
    const page = await b.openPage('https://search.example/')
    b.go(11, MAIL, LOGIN)
    b.go(11, LOGIN.url, LOGIN)
    b.go(11, 'https://sso.university.example/idp/form', {
      url: 'https://sso.university.example/idp/form',
      form: true,
    })
    expect(await b.find(page)).toBe('https://outlook.office.example/mail/inbox')
    // The search page only led there: it is not a tab of that site.
    expect(await b.find(page)).toBeUndefined()
  })

  it("leaves a site's own sign-in to that site's tabs", async () => {
    const b = fakeBrowser()
    b.open.set(5, { url: 'https://news.example/' })
    const page = await b.openPage('https://news.example/today')
    b.go(11, 'https://shop.example/cart', { url: 'https://shop.example/cart' })
    b.go(11, 'https://shop.example/login', {
      url: 'https://shop.example/login',
      form: true,
    })
    expect(await b.find(page)).toBeUndefined()
  })
})

describe('a signed-in tab that is still called a sign-in page', () => {
  const asked: FakeTab = { url: 'https://app.example/login', form: true }

  it('is judged by whether it shows a form', async () => {
    const b = fakeBrowser()
    b.open.set(4, asked)
    b.open.set(5, { url: 'https://app.example/login?next=1', form: true })
    b.open.set(6, { url: 'https://app.example/login#/inbox', title: 'Login' })
    expect(await b.find(1)).toBe('https://app.example/login#/inbox')
  })

  it('comes after a tab whose name says nothing of a sign-in', async () => {
    const b = fakeBrowser()
    b.open.set(4, asked)
    b.open.set(5, { url: 'https://app.example/home', title: 'Log in' })
    b.open.set(6, { url: 'https://app.example/inbox', title: 'Inbox' })
    expect(await b.find(1)).toBe('https://app.example/inbox')
    expect(await b.find(1)).toBe('https://app.example/home')
    expect(await b.find(1)).toBeUndefined()
  })
})

describe('signed-in tabs that are not simply open', () => {
  const asked: FakeTab = { url: 'https://app.example/login', form: true }
  const inbox = (more: Partial<FakeTab>): FakeTab => ({
    url: 'https://app.example/inbox',
    ...more,
  })

  it('leaves tabs asleep while an awake one will do', async () => {
    const b = fakeBrowser()
    b.open.set(4, asked)
    b.open.set(5, inbox({ asleep: true }))
    b.open.set(6, inbox({ url: 'https://app.example/news' }))
    expect(await b.find(1)).toBe('https://app.example/news')
    expect(b.woken).toEqual([])
  })

  it('wakes them one at a time, until one shows no form', async () => {
    const b = fakeBrowser()
    b.open.set(4, asked)
    b.open.set(
      5,
      inbox({ url: 'https://app.example/a', asleep: true, form: true }),
    )
    b.open.set(6, inbox({ url: 'https://app.example/b', asleep: true }))
    b.open.set(7, inbox({ url: 'https://app.example/c', asleep: true }))
    b.open.set(8, { url: 'https://other.example/', asleep: true })
    expect(await b.find(1)).toBe('https://app.example/b')
    expect(b.woken).toEqual([5, 6])
  })

  it('does not wake a whole window of them', async () => {
    const b = fakeBrowser()
    b.open.set(4, asked)
    for (let tab = 20; tab < 30; tab++) {
      b.open.set(tab, inbox({ asleep: true, form: true }))
    }
    expect(await b.find(1)).toBeUndefined()
    expect(b.woken.length).toBeLessThanOrEqual(3)
  })

  it('finds one in another window, but never a private one', async () => {
    const b = fakeBrowser()
    b.open.set(4, asked)
    b.open.set(
      5,
      inbox({ url: 'https://app.example/p', isPrivate: true, windowId: 2 }),
    )
    expect(await b.find(1)).toBeUndefined()
    b.open.set(6, inbox({ windowId: 3 }))
    expect(await b.find(1)).toBe('https://app.example/inbox')
  })
})
