import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { executeTool } from './framework'
import { drivesPage } from './tab-guard'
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
      newPage: async (
        url: string,
        opts?: { onCreated?: (tabId: number) => void },
      ) => {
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
    expect(drivesPage({ name: 'cookies' }, { action: 'list' })).toBe(false)
    expect(drivesPage({ name: 'crawl' }, { page: 1 })).toBe(false)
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
