/**
 * Closing a page that asks "Leave site?": Browser.closeTab answers at once,
 * the dialog opens a moment later and holds the tab. Runs the real page
 * registry, dialog tracker and tools over a fake CDP connection.
 */
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import type { CdpConnection } from '@roo/browser-core/core/connection'
import { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { dialog } from './dialog'
import { executeTool, type ToolResult } from './framework'
import { forgetKeptPages } from './leave-dialog'
import { navigate } from './navigate'
import { popups } from './popups'
import { tabs } from './tabs'

const caller: TabCaller = { id: 'conversation:a', label: 'run a' }

const text = (result: ToolResult) =>
  result.content
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n')

function fakeBrowser() {
  const open = new Map<number, { url: string; unsaved: boolean }>()
  const handlers = new Map<string, Array<(p: unknown, sid: string) => void>>()
  const rootHandlers = new Map<string, Array<(p: unknown) => void>>()
  let nextTab = 11
  const emit = (event: string, params: unknown, sid: string) => {
    for (const h of handlers.get(event) ?? []) h(params, sid)
  }
  const info = (tabId: number) => {
    const tab = open.get(tabId)
    if (!tab) throw new Error('CDP error: No tab with given id')
    return {
      targetId: `T${tabId}`,
      tabId,
      url: tab.url,
      title: '',
      isActive: false,
      isLoading: false,
      loadProgress: 1,
      isPinned: false,
      windowId: 1,
    }
  }
  const attached = new Set<string>()
  const answers: string[] = []
  /** Navigations the browser holds until its "Leave site?" is answered. */
  const held = new Map<string, (accept: boolean) => void>()
  const askToLeave = (tabId: number) =>
    emit(
      'Page.javascriptDialogOpening',
      { type: 'beforeunload', message: '', url: '', frameId: `T${tabId}` },
      `S-T${tabId}`,
    )
  const Browser = {
    getTabs: async () => ({ tabs: [...open.keys()].map(info) }),
    getTabInfo: async ({ tabId }: { tabId: number }) => ({ tab: info(tabId) }),
    createTab: async ({ url }: { url: string }) => {
      const tabId = nextTab++
      open.set(tabId, { url, unsaved: false })
      return { tab: info(tabId) }
    },
    closeTab: async ({ tabId }: { tabId: number }) => {
      if (!open.get(tabId)?.unsaved) {
        open.delete(tabId)
        return {}
      }
      setTimeout(() => {
        if (!attached.has(`S-T${tabId}`)) return
        askToLeave(tabId)
      }, 5)
      return {}
    },
  }
  const any = (sid?: string): unknown =>
    new Proxy(
      {},
      {
        get: (_t, method) => {
          if (method === 'on') return () => () => {}
          return async (params: { accept?: boolean; url?: string } = {}) => {
            if (method === 'getFrameTree') {
              return { frameTree: { frame: { id: sid?.slice(2), url: '' } } }
            }
            if (method === 'handleJavaScriptDialog' && sid) {
              emit('Page.javascriptDialogClosed', {}, sid)
              answers.push(params.accept ? 'leave' : 'stay')
              const leave = held.get(sid)
              held.delete(sid)
              if (leave) leave(params.accept === true)
              else if (params.accept) open.delete(Number(sid.slice(3)))
            }
            if (method === 'evaluate') {
              return { result: { value: { readyState: 'complete', url: '' } } }
            }
            const tab = sid && open.get(Number(sid.slice(3)))
            if (method === 'navigate' && tab && params.url) {
              const { url } = params
              if (tab.unsaved) {
                const left = new Promise<boolean>((resolve) => {
                  held.set(sid, resolve)
                })
                setTimeout(() => askToLeave(Number(sid.slice(3))), 5)
                if (!(await left)) return { errorText: 'net::ERR_ABORTED' }
              }
              Object.assign(tab, { url, unsaved: false })
            }
            return {}
          }
        },
      },
    )
  const session = (sid: string) =>
    new Proxy({}, { get: () => any(sid) }) as unknown
  const connection = {
    Browser,
    Target: {
      on: (event: string, h: (p: unknown) => void) => {
        rootHandlers.set(event, [...(rootHandlers.get(event) ?? []), h])
        return () => {}
      },
      setDiscoverTargets: async () => ({}),
      attachToTarget: async ({ targetId }: { targetId: string }) => {
        attached.add(`S-${targetId}`)
        return { sessionId: `S-${targetId}` }
      },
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
  return {
    open,
    answers,
    askToLeave,
    session: new BrowserSession(connection),
    popupOpened: (tabId: number) => {
      open.set(tabId, { url: 'https://popup.example/', unsaved: true })
      for (const h of rootHandlers.get('targetCreated') ?? []) {
        h({
          targetInfo: {
            targetId: `T${tabId}`,
            type: 'page',
            url: 'https://popup.example/',
            openerId: 'T1',
          },
        })
      }
    },
  }
}

afterEach(() => {
  setSystemTime()
})

async function openForm(b: ReturnType<typeof fakeBrowser>) {
  const opened = await executeTool(
    tabs,
    { action: 'new', url: 'https://form.example/' },
    { session: b.session, caller },
  )
  const page = (opened.structuredContent as { page: number }).page
  const tab = b.open.get(b.session.pages.getTabId(page) as number)
  if (tab) tab.unsaved = true
  return page
}

describe('closing a page that asks "Leave site?"', () => {
  it('says the page is still open and lets the agent answer', async () => {
    const b = fakeBrowser()
    const ctx = { session: b.session, caller }
    const page = await openForm(b)

    const result = await executeTool(tabs, { action: 'close', page }, ctx)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`Page ${page} is still open`)
    expect(text(result)).toContain('`dialog`')

    const listed = await executeTool(tabs, { action: 'list' }, ctx)
    expect(text(listed)).toContain(`[${page}] https://form.example/`)
    expect(text(listed)).toContain('yours')

    const answered = await executeTool(dialog, { action: 'accept', page }, ctx)
    expect(answered.isError).toBeFalsy()
    expect(b.open.size).toBe(0)
  })

  it("leaves the answer on the user's own tab to the user", async () => {
    const b = fakeBrowser()
    b.open.set(5, { url: 'https://mail.example/', unsaved: true })
    const [info] = await b.session.pages.list()
    tabOwnershipOf(b.session).grantClose([5], caller.id)
    const result = await executeTool(
      tabs,
      { action: 'close', page: info.pageId },
      { session: b.session, caller },
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain("user's own tab")
    expect(b.open.has(5)).toBe(true)
  })

  it('does not call a popup closed either', async () => {
    const b = fakeBrowser()
    b.popupOpened(6)
    const [info] = await b.session.pages.list()
    const result = await executeTool(
      popups,
      { action: 'close', page: info.pageId },
      { session: b.session },
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('is still open')
  })

  it('still closes an ordinary page', async () => {
    const b = fakeBrowser()
    const page = await openForm(b)
    const tab = b.open.get(b.session.pages.getTabId(page) as number)
    if (tab) tab.unsaved = false
    const result = await executeTool(
      tabs,
      { action: 'close', page },
      { session: b.session, caller },
    )
    expect(text(result)).toBe(`closed page ${page}`)
    expect(b.session.pages.getInfo(page)).toBeUndefined()
  })
})

describe("the user's own tab with unsaved text in Full access", () => {
  const full: TabCaller = { ...caller, fullAccess: true }

  async function usersTab() {
    const b = fakeBrowser()
    b.open.set(5, { url: 'https://mail.example/', unsaved: true })
    const [{ pageId: page }] = await b.session.pages.list()
    const ctx = { session: b.session, caller: full, fullAccess: true }
    return {
      ...b,
      page,
      ctx,
      close: () => executeTool(tabs, { action: 'close', page }, ctx),
      leave: () =>
        executeTool(navigate, { page, url: 'https://news.example/' }, ctx),
      /** Whether a box is left on the tab. */
      isAsking: () => b.session.pageUi.pendingDialog(page) !== undefined,
    }
  }

  for (const how of ['close', 'leave'] as const) {
    it(`keeps the text when the agent wants to ${how} it, and leaves no box`, async () => {
      const b = await usersTab()
      const result = text(await b[how]())
      expect(b.answers).toEqual(['stay'])
      expect(b.isAsking()).toBe(false)
      expect(b.open.get(5)?.url).toBe('https://mail.example/')
      expect(result).toContain('stays open')
      expect(result).toContain('go on with your task')
      expect(result).not.toMatch(/tell them|ask the user/i)
    })

    it(`can ${how} it when the user asked to lose the text`, async () => {
      const b = await usersTab()
      await b[how]()
      const accept = { action: 'accept', page: b.page }
      expect(text(await executeTool(dialog, accept, b.ctx))).toContain('again')
      await b[how]()
      expect(b.answers).toEqual(['stay', 'leave'])
      expect(b.open.get(5)?.url).toBe(
        how === 'close' ? undefined : 'https://news.example/',
      )
      // One yes is for one time, and for nothing Roo has not kept.
      expect((await executeTool(dialog, accept, b.ctx)).isError).toBe(true)
    })
  }

  it('says that the tab is closed once it is', async () => {
    const b = await usersTab()
    await b.close()
    await executeTool(dialog, { action: 'accept', page: b.page }, b.ctx)
    expect(text(await b.close())).toBe(`closed page ${b.page}`)
  })

  it('forgets such a yes when the run ends', async () => {
    const b = await usersTab()
    await b.close()
    await executeTool(dialog, { action: 'accept', page: b.page }, b.ctx)
    forgetKeptPages(b.session, full.id)
    await b.close()
    expect(b.answers).toEqual(['stay', 'stay'])
  })

  it('answers a box that opens only after the call, at the next one', async () => {
    const b = await usersTab()
    const list = () => executeTool(tabs, { action: 'list' }, b.ctx)
    Object.assign(b.open.get(5) ?? {}, { unsaved: false })
    await b.leave()
    b.askToLeave(5)
    expect(text(await list())).toContain('stays open')
    expect(b.answers).toEqual(['stay'])

    // Long after the agent did anything there it is the user's own click.
    setSystemTime(Date.now() + 60_000)
    b.askToLeave(5)
    await list()
    expect(b.isAsking()).toBe(true)
  })

  it('leaves no box when the run is stopped', async () => {
    const b = await usersTab()
    const stop = new AbortController()
    const leaving = executeTool(
      navigate,
      { page: b.page, url: 'https://news.example/' },
      { ...b.ctx, signal: stop.signal },
    )
    b.session.pageUi.onDialog(b.page, () => stop.abort())
    await expect(leaving).rejects.toThrow()
    expect(b.answers).toEqual(['stay'])
  })

  it('still leaves the answer on its own page to the agent', async () => {
    const b = fakeBrowser()
    const page = await openForm(b)
    const ctx = { session: b.session, caller: full, fullAccess: true }
    const own = b.session.pages.getTabId(page) as number
    tabOwnershipOf(b.session).claim(own, full)
    await executeTool(navigate, { page, url: 'https://news.example/' }, ctx)
    expect(b.answers).toEqual([])
    expect(b.session.pageUi.pendingDialog(page)).toBeDefined()
    await executeTool(dialog, { action: 'accept', page }, ctx)
    expect(b.answers).toEqual(['leave'])
  })
})
