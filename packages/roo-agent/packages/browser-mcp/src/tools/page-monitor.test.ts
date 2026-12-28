import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { consoleTool } from './console'
import { executeTool } from './framework'
import { network } from './network'
import { network_route } from './network-route'
import {
  existingPageMonitor,
  livePageMonitors,
  MONITOR_LIMITS,
} from './page-monitor'
import { performance } from './performance'
import { tabs } from './tabs'

type Handler = (params: unknown, sessionId: string) => void

/** Fake CDP connection with several pages, each monitor getting its own session. */
function fakePages() {
  const handlers = new Map<string, Handler[]>()
  const calls: { method: string; sessionId: string; params?: unknown }[] = []
  const detached: string[] = []
  let nextMonitor = 0
  let epoch = 1
  const sessionApi = (sessionId: string) =>
    new Proxy(
      {},
      {
        get: (_, domain: string) =>
          new Proxy(
            {},
            {
              get: (_, method: string) => async (params?: unknown) => {
                const name = `${domain}.${method}`
                calls.push({ method: name, sessionId, params })
                if (name === 'Debugger.setBreakpointByUrl') {
                  return { breakpointId: `bp-${sessionId}`, locations: [] }
                }
                return {}
              },
            },
          ),
      },
    )
  const emit = (event: string, sessionId: string, params: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(params, sessionId)
  }
  const protocol = {
    session: sessionApi,
    onSessionEvent(event: string, handler: Handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => list.splice(list.indexOf(handler), 1)
    },
    Target: {
      attachToTarget: async () => ({ sessionId: `m${++nextMonitor}` }),
      detachFromTarget: async (params: { sessionId: string }) => {
        detached.push(params.sessionId)
        return {}
      },
      on: () => () => {},
    },
  }
  const url = (pageId: number) => `https://p${pageId}.test/`
  const session = {
    protocol,
    connectionEpoch: () => epoch,
    pages: {
      getSession: async (pageId: number) => ({
        targetId: `t${pageId}`,
        sessionId: `page-${pageId}`,
        session: sessionApi(`page-${pageId}`),
        url: url(pageId),
      }),
      getInfo: (pageId: number) => ({
        pageId,
        targetId: `t${pageId}`,
        url: url(pageId),
        tabId: 100 + pageId,
      }),
      refresh: async (pageId: number) => ({ url: url(pageId) }),
    },
  } as unknown as BrowserSession
  return {
    session,
    emit,
    calls,
    detached,
    setEpoch: (value: number) => {
      epoch = value
    },
  }
}

function textOf(result: { content: unknown[] }): string {
  return result.content
    .map((item) => (item as { text?: string }).text ?? '')
    .join('\n')
}

describe('page monitor eviction', () => {
  it('keeps captures, routes and logpoints on pages the agent worked in', async () => {
    const fake = fakePages()
    const ctx = { session: fake.session }
    await executeTool(network, { page: 1, action: 'start' }, ctx)
    fake.emit('Network.requestWillBeSent', 'm1', {
      requestId: 'r1',
      type: 'Fetch',
      wallTime: 1,
      timestamp: 1,
      request: {
        url: 'https://p1.test/pay',
        method: 'POST',
        headers: {},
        postData: 'a=1',
      },
    })
    await executeTool(
      network_route,
      { page: 1, action: 'add', urlPattern: '*/pay', effect: 'block' },
      ctx,
    )
    await executeTool(
      consoleTool,
      {
        page: 1,
        action: 'logpoint',
        file: 'app.js',
        line: 1,
        expression: '"LP"',
      },
      ctx,
    )

    // Use the console on 24 other pages: the limit is 24 monitors.
    for (let page = 2; page <= 25; page++) {
      await executeTool(consoleTool, { page }, ctx)
    }

    const list = await executeTool(network, { page: 1, action: 'list' }, ctx)
    expect(textOf(list)).toContain('Capturing; 1 matching of 1 requests')
    const routes = await executeTool(
      network_route,
      { page: 1, action: 'list' },
      ctx,
    )
    expect(textOf(routes)).toContain('*/pay')
    const logpoints = await executeTool(
      consoleTool,
      { page: 1, action: 'logpoints' },
      ctx,
    )
    expect(textOf(logpoints)).toContain('lp1')
    expect(fake.detached).not.toContain('m1')
    expect(fake.detached).toContain('m2')
  })

  it('keeps a new page monitor when every other page is pinned', async () => {
    const fake = fakePages()
    const ctx = { session: fake.session }
    for (let page = 1; page <= 24; page++) {
      await executeTool(network, { page, action: 'start' }, ctx)
    }
    await executeTool(consoleTool, { page: 25 }, ctx)
    expect(fake.detached).not.toContain('m25')
    const again = await executeTool(consoleTool, { page: 25 }, ctx)
    expect(again.isError).toBeFalsy()
    expect(fake.detached).not.toContain('m25')
  })

  it('keeps a recording trace when every other page is pinned', async () => {
    const fake = fakePages()
    const ctx = { session: fake.session }
    for (let page = 1; page <= 24; page++) {
      if (page === 2) {
        await executeTool(performance, { page, action: 'start' }, ctx)
      } else {
        await executeTool(network, { page, action: 'start' }, ctx)
      }
    }
    await executeTool(consoleTool, { page: 25 }, ctx)
    expect(fake.detached).toEqual(['m1'])
  })

  it('keeps a trace that is still handing over its events', async () => {
    const fake = fakePages()
    const ctx = { session: fake.session }
    await executeTool(performance, { page: 1, action: 'start' }, ctx)
    const stopping = executeTool(performance, { page: 1, action: 'stop' }, ctx)
    while (!fake.calls.some((call) => call.method === 'Tracing.end')) {
      await Bun.sleep(1)
    }
    for (let page = 2; page <= 25; page++) {
      await executeTool(consoleTool, { page }, ctx)
    }
    expect(fake.detached).toEqual(['m2'])
    fake.emit('Tracing.dataCollected', 'm1', {
      value: [{ name: 'late', cat: '', ph: 'I', ts: 1, pid: 1, tid: 1 }],
    })
    fake.emit('Tracing.tracingComplete', 'm1', {})
    expect((await stopping).structuredContent).toMatchObject({ eventCount: 1 })
  })

  it('clears routes and logpoints when a tab is given back', async () => {
    const fake = fakePages()
    const caller = {
      id: 'conversation:x',
      label: 'run x',
      grantedTabIds: [101],
    }
    const ctx = { session: fake.session, caller }
    await executeTool(network, { page: 1, action: 'start' }, ctx)
    await executeTool(
      network_route,
      { page: 1, action: 'add', urlPattern: '*/pay', effect: 'block' },
      ctx,
    )
    await executeTool(
      consoleTool,
      {
        page: 1,
        action: 'logpoint',
        file: 'app.js',
        line: 1,
        expression: '"LP"',
      },
      ctx,
    )
    expect(
      fake.calls.some(
        (c) => c.method === 'Fetch.enable' && c.sessionId === 'm1',
      ),
    ).toBe(true)
    expect(
      fake.calls.some(
        (c) =>
          c.method === 'Debugger.setBreakpointByUrl' && c.sessionId === 'm1',
      ),
    ).toBe(true)

    const back = await executeTool(tabs, { action: 'handoff', page: 1 }, ctx)
    expect(back.isError).toBeFalsy()
    expect(textOf(back)).toContain('Its routes were removed.')
    expect(textOf(back)).toContain('Its logpoints were removed.')
    expect(textOf(back)).toContain('Its network capture was stopped.')
    expect(
      fake.calls.some(
        (c) => c.method === 'Fetch.disable' && c.sessionId === 'm1',
      ),
    ).toBe(true)
    expect(
      fake.calls.some(
        (c) => c.method === 'Debugger.removeBreakpoint' && c.sessionId === 'm1',
      ),
    ).toBe(true)
    const reader = { session: fake.session }
    const routes = await executeTool(
      network_route,
      { page: 1, action: 'list' },
      reader,
    )
    expect(textOf(routes)).toContain('No routes on this page.')
    const logpoints = await executeTool(
      consoleTool,
      { page: 1, action: 'logpoints' },
      reader,
    )
    expect(textOf(logpoints)).not.toContain('lp1')
    const capture = await executeTool(
      network,
      { page: 1, action: 'list' },
      reader,
    )
    expect(textOf(capture)).toContain('Not capturing')
  })

  it('bounds the registry when every monitored page is pinned', async () => {
    const fake = fakePages()
    const ctx = { session: fake.session }
    for (let page = 1; page <= MONITOR_LIMITS.MONITORED_PAGES; page++) {
      const added = await executeTool(
        network_route,
        { page, action: 'add', urlPattern: `*/page${page}*`, effect: 'block' },
        ctx,
      )
      expect(added.isError).toBeFalsy()
    }
    const added = await executeTool(
      network_route,
      { page: 25, action: 'add', urlPattern: '*/page25*', effect: 'block' },
      ctx,
    )
    expect(added.isError).toBeFalsy()
    expect(livePageMonitors(fake.session)).toHaveLength(
      MONITOR_LIMITS.MONITORED_PAGES,
    )
    expect(fake.detached).not.toContain('m25')
    const list = await executeTool(
      network_route,
      { page: 25, action: 'list' },
      ctx,
    )
    expect(textOf(list)).toContain('*/page25*')
  })

  it('does not return monitors from an old browser connection', async () => {
    const fake = fakePages()
    const ctx = { session: fake.session }
    await executeTool(
      network_route,
      { page: 1, action: 'add', urlPattern: '*/order*', effect: 'block' },
      ctx,
    )
    expect(await existingPageMonitor(fake.session, 1)).toBeDefined()
    expect(livePageMonitors(fake.session)).toHaveLength(1)
    fake.setEpoch(2)
    expect(await existingPageMonitor(fake.session, 1)).toBeUndefined()
    expect(livePageMonitors(fake.session)).toHaveLength(0)
  })
})
