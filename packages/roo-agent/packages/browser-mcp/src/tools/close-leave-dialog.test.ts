/**
 * Closing a page that asks "Leave site?": Browser.closeTab answers at once,
 * the dialog opens a moment later and holds the tab. Runs the real page
 * registry, dialog tracker and tools over a fake CDP connection.
 */
import { describe, expect, it } from 'bun:test'
import type { CdpConnection } from '@roo/browser-core/core/connection'
import { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { dialog } from './dialog'
import { executeTool, type ToolResult } from './framework'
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
        emit(
          'Page.javascriptDialogOpening',
          { type: 'beforeunload', message: '', url: '', frameId: `T${tabId}` },
          `S-T${tabId}`,
        )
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
          return async (params: { accept?: boolean } = {}) => {
            if (method === 'getFrameTree') {
              return { frameTree: { frame: { id: sid?.slice(2), url: '' } } }
            }
            if (method === 'handleJavaScriptDialog' && sid) {
              emit('Page.javascriptDialogClosed', {}, sid)
              if (params.accept) open.delete(Number(sid.slice(3)))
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

  it('does so too after the agent worked in that tab in Full access', async () => {
    const b = fakeBrowser()
    b.open.set(5, { url: 'https://mail.example/', unsaved: true })
    const [info] = await b.session.pages.list()
    const fullCaller = { ...caller, fullAccess: true }
    expect(tabOwnershipOf(b.session).checkDrive(5, fullCaller).ok).toBe(true)
    const result = await executeTool(
      tabs,
      { action: 'close', page: info.pageId },
      { session: b.session, caller: fullCaller },
    )
    expect(text(result)).toContain("user's own tab")
    expect(text(result)).not.toContain('accept closes the tab')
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
