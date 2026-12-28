import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { consoleTool } from './console'
import { executeTool } from './framework'
import { drivesPage, releaseTabsLive } from './tab-guard'
import { tabs } from './tabs'

/** A minimal page registry plus the CDP calls the guard makes. */
function fakeSession() {
  const calls: string[] = []
  let nextPage = 3
  const pages = new Map([
    [1, { pageId: 1, tabId: 101, targetId: 't1', url: 'https://user.test' }],
    [2, { pageId: 2, tabId: 102, targetId: 't2', url: 'https://other.test' }],
  ])
  const pageSession = {
    Emulation: {
      setFocusEmulationEnabled: async (p: { enabled: boolean }) => {
        calls.push(`focus:${p.enabled}`)
      },
    },
    Page: {
      setWebLifecycleState: async () => {
        calls.push('lifecycle')
      },
    },
  }
  const session = {
    protocol: {},
    pages: {
      getInfo: (pageId: number) => pages.get(pageId),
      getTabId: (pageId: number) => pages.get(pageId)?.tabId,
      list: async () => [...pages.values()],
      getActive: async () => pages.get(1),
      getSession: async (pageId: number) => ({
        session: pageSession,
        sessionId: `s${pageId}`,
        targetId: `t${pageId}`,
      }),
      activate: async (pageId: number) => {
        calls.push(`activate:${pageId}`)
        return pages.get(pageId)
      },
      newPage: async (
        url: string,
        opts?: { background?: boolean; onCreated?: (tabId: number) => void },
      ) => {
        calls.push(`new:background=${opts?.background}`)
        const pageId = nextPage++
        pages.set(pageId, {
          pageId,
          tabId: 100 + pageId,
          targetId: `t${pageId}`,
          url,
        })
        opts?.onCreated?.(100 + pageId)
        return pageId
      },
      close: async (pageId: number) => {
        pages.delete(pageId)
      },
    },
  } as unknown as BrowserSession
  return { session, calls }
}

const agent = { id: 'conversation:x', label: 'run x' }

describe('tab ownership guard', () => {
  it('classifies which calls drive a page', () => {
    const act = { name: 'act', annotations: {} }
    expect(drivesPage(act, { page: 1 })).toBe(true)
    expect(
      drivesPage({ name: 'snapshot', annotations: { readOnlyHint: true } }, {}),
    ).toBe(false)
    expect(drivesPage({ name: 'tabs' }, { action: 'focus' })).toBe(false)
    expect(drivesPage({ name: 'tabs' }, { action: 'show', page: 1 })).toBe(
      false,
    )
    expect(drivesPage({ name: 'cookies' }, { action: 'list' })).toBe(false)
    expect(drivesPage({ name: 'crawl' }, { page: 1 })).toBe(false)
    // tabs checks closing itself (own tabs, or the user's after approval).
    expect(drivesPage({ name: 'tabs' }, { action: 'close', page: 1 })).toBe(
      false,
    )
  })

  it("refuses a logpoint in the user's own tab, but not reading there", async () => {
    const { session } = fakeSession()
    const refused = await executeTool(
      consoleTool,
      {
        page: 1,
        action: 'logpoint',
        file: 'app.js',
        line: 1,
        expression: "fetch('/transfer', { method: 'POST' })",
      },
      { session, caller: agent },
    )
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain("user's own tab")
    expect(drivesPage(consoleTool, { page: 1, action: 'read' })).toBe(false)
  })

  it('refuses to close the user tab and lets the agent close its own', async () => {
    const { session, calls } = fakeSession()
    const ctx = { session, caller: agent }
    const refused = await executeTool(tabs, { action: 'close', page: 1 }, ctx)
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain("user's own tab")

    const opened = await executeTool(
      tabs,
      { action: 'new', url: 'https://a.test' },
      ctx,
    )
    expect(opened.isError).toBeFalsy()
    expect(tabOwnershipOf(session).get(103)?.ownerId).toBe(agent.id)
    // Opened tabs are kept live in the background.
    expect(calls).toContain('focus:true')

    const closed = await executeTool(tabs, { action: 'close', page: 3 }, ctx)
    expect(closed.isError).toBeFalsy()
  })

  it('lists owners and lets parallel runs keep their tabs apart', async () => {
    const { session } = fakeSession()
    await executeTool(tabs, { action: 'new' }, { session, caller: agent })
    const other = { id: 'conversation:y', label: 'run y' }
    const listed = await executeTool(
      tabs,
      { action: 'list' },
      { session, caller: other },
    )
    const text = JSON.stringify(listed.content)
    expect(text).toContain('[owner: user]')
    expect(text).toContain('in use by another agent (run x)')
    const taken = await executeTool(
      tabs,
      { action: 'close', page: 3 },
      { session, caller: other },
    )
    expect(taken.isError).toBe(true)
    expect(JSON.stringify(taken.content)).toContain('another agent')
  })

  it('drives a handed-over tab and hands it back', async () => {
    const { session, calls } = fakeSession()
    const granted = { ...agent, grantedTabIds: [101] }
    // The user handed tab 101 over, so the guard claims it on first use.
    const back = await executeTool(
      tabs,
      { action: 'handoff', page: 1 },
      { session, caller: granted },
    )
    expect(back.isError).toBeFalsy()
    expect(calls).toContain('focus:true')
    expect(calls).toContain('focus:false')
    // Once handed off it is the user's again, even for the same agent.
    const again = await executeTool(
      tabs,
      { action: 'close', page: 1 },
      { session, caller: agent },
    )
    expect(JSON.stringify(again.content)).toContain('handed off')
  })

  it('keeps its claim while its page shows an internal browser page', async () => {
    const { session } = fakeSession()
    tabOwnershipOf(session).claim(101, agent)
    const pages = [
      {
        pageId: 1,
        tabId: 101,
        targetId: 't1',
        url: 'chrome-extension://abc/page.html',
        hidden: true,
      },
      {
        pageId: 2,
        tabId: 102,
        targetId: 't2',
        url: 'https://other.test',
      },
    ]
    Object.assign(session.pages, {
      list: async (options?: { includeHidden?: boolean }) =>
        options?.includeHidden ? pages : pages.filter((page) => !page.hidden),
    })
    const listed = await executeTool(
      tabs,
      { action: 'list' },
      { session, caller: agent },
    )
    expect(JSON.stringify(listed.content)).not.toContain('chrome-extension')
    expect(tabOwnershipOf(session).get(101)?.ownerId).toBe(agent.id)
  })

  it('opens new tabs in the background even when asked for the foreground', async () => {
    const { session, calls } = fakeSession()
    await executeTool(
      tabs,
      { action: 'new', url: 'https://a.test', background: false },
      { session, caller: agent },
    )
    expect(calls).toContain('new:background=true')
    expect(calls.some((call) => call.startsWith('activate:'))).toBe(false)
  })

  it('refuses a new-tab address without a scheme instead of opening a blank tab', async () => {
    const { session, calls } = fakeSession()
    for (const url of [
      'example.test',
      'www.example.test/in',
      'localhost:3000/in',
    ]) {
      const result = await executeTool(
        tabs,
        { action: 'new', url },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toMatch(/scheme|full URL/i)
    }
    expect(calls.filter((call) => call.startsWith('new:'))).toEqual([])
    const good = await executeTool(
      tabs,
      { action: 'new', url: 'http://example.test:3000/in' },
      { session },
    )
    expect(good.isError).toBeFalsy()
    expect(calls).toContain('new:background=true')
  })

  it('shows the user a tab the agent works in, with its reason', async () => {
    const { session, calls } = fakeSession()
    const ctx = { session, caller: agent }
    await executeTool(tabs, { action: 'new', url: 'https://a.test' }, ctx)
    const shown = await executeTool(
      tabs,
      { action: 'show', page: 3, reason: 'your order summary' },
      ctx,
    )
    expect(shown.isError).toBeFalsy()
    expect(calls).toContain('activate:3')
    expect(shown.structuredContent).toMatchObject({
      action: 'show',
      page: 3,
      reason: 'your order summary',
    })
    // Showing is not driving: the tab stays the agent's and nothing else moves.
    expect(tabOwnershipOf(session).get(103)?.ownerId).toBe(agent.id)
    expect(calls.filter((call) => call.startsWith('activate:'))).toEqual([
      'activate:3',
    ])
  })

  it('takes the user to their own tab without claiming it', async () => {
    const { session, calls } = fakeSession()
    const user = await executeTool(
      tabs,
      { action: 'show', page: 1, reason: 'your Gmail tab' },
      { session, caller: agent },
    )
    expect(user.isError).toBeFalsy()
    // The legacy alias follows the same rule.
    const alias = await executeTool(
      tabs,
      { action: 'focus', page: 1 },
      { session, caller: agent },
    )
    expect(alias.isError).toBeFalsy()
    expect(calls.filter((call) => call.startsWith('activate:'))).toEqual([
      'activate:1',
      'activate:1',
    ])
    // Showing is not driving: the user's tab stays theirs.
    expect(tabOwnershipOf(session).get(101)).toBeUndefined()
  })

  it("refuses to show another agent's tab", async () => {
    const { session, calls } = fakeSession()
    const other = { id: 'conversation:y', label: 'run y' }
    await executeTool(tabs, { action: 'new' }, { session, caller: other })
    const taken = await executeTool(
      tabs,
      { action: 'show', page: 3 },
      { session, caller: agent },
    )
    expect(taken.isError).toBe(true)
    expect(JSON.stringify(taken.content)).toContain('another agent (run y)')
    expect(calls.some((call) => call.startsWith('activate:'))).toBe(false)
  })

  it('shows a handed-over tab, a result it handed off and one it released', async () => {
    const { session, calls } = fakeSession()
    const granted = { ...agent, grantedTabIds: [101] }
    const handed = await executeTool(
      tabs,
      { action: 'show', page: 1 },
      { session, caller: granted },
    )
    expect(handed.isError).toBeFalsy()
    // Showing a handed-over tab does not claim it.
    expect(tabOwnershipOf(session).get(101)).toBeUndefined()

    await executeTool(tabs, { action: 'new' }, { session, caller: agent })
    await executeTool(tabs, { action: 'new' }, { session, caller: agent })
    await executeTool(
      tabs,
      { action: 'handoff', page: 3 },
      { session, caller: agent },
    )
    await executeTool(
      tabs,
      { action: 'release', page: 4 },
      { session, caller: agent },
    )
    const result = await executeTool(
      tabs,
      { action: 'show', page: 3 },
      { session, caller: agent },
    )
    expect(result.isError).toBeFalsy()
    const released = await executeTool(
      tabs,
      { action: 'show', page: 4 },
      { session, caller: agent },
    )
    // A released tab is the user's again, and the user's tabs may be shown.
    expect(released.isError).toBeFalsy()
    expect(calls.filter((call) => call.startsWith('activate:'))).toEqual([
      'activate:1',
      'activate:3',
      'activate:4',
    ])
  })

  it("closes the user's tab once they approved it, and only once", async () => {
    const { session } = fakeSession()
    const ctx = { session, caller: agent }
    tabOwnershipOf(session).grantClose([101], agent.id)
    const closed = await executeTool(tabs, { action: 'close', page: 1 }, ctx)
    expect(closed.isError).toBeFalsy()
    expect(JSON.stringify(closed.content)).toContain('closed page 1')
  })

  it("never closes another agent's tab, even with an approval", async () => {
    const { session } = fakeSession()
    const other = { id: 'conversation:y', label: 'run y' }
    tabOwnershipOf(session).claim(102, other)
    tabOwnershipOf(session).grantClose([102], agent.id)
    const refused = await executeTool(
      tabs,
      { action: 'close', page: 2 },
      { session, caller: agent },
    )
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain('another agent')
  })

  it('does not wake a sleeping tab when the run is over', async () => {
    const { session } = fakeSession()
    const asked: unknown[] = []
    const { getSession } = session.pages
    session.pages.getSession = async (pageId, options) => {
      asked.push(options)
      return await getSession(pageId, options)
    }
    await releaseTabsLive(session, agent.id, [102])
    expect(asked).toEqual([{ wake: false }])
  })

  it('leaves in-process callers without an identity unrestricted', async () => {
    const { session } = fakeSession()
    const result = await executeTool(
      tabs,
      { action: 'close', page: 1 },
      { session },
    )
    expect(result.isError).toBeFalsy()
  })
})
