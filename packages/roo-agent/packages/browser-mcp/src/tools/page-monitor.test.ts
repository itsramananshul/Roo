import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { consoleTool } from './console'
import { executeTool } from './framework'
import { network } from './network'
import { network_route } from './network-route'

type Handler = (params: unknown, sessionId: string) => void

/** Fake CDP connection with several pages, each monitor getting its own session. */
function fakePages() {
  const handlers = new Map<string, Handler[]>()
  const calls: { method: string; sessionId: string; params?: unknown }[] = []
  const detached: string[] = []
  let nextMonitor = 0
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
    connectionEpoch: () => 1,
    pages: {
      getSession: async (pageId: number) => ({
        targetId: `t${pageId}`,
        sessionId: `page-${pageId}`,
        session: sessionApi(`page-${pageId}`),
        url: url(pageId),
      }),
      getInfo: (pageId: number) => ({
        pageId,
        url: url(pageId),
        tabId: 100 + pageId,
      }),
      refresh: async (pageId: number) => ({ url: url(pageId) }),
    },
  } as unknown as BrowserSession
  return { session, emit, calls, detached }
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
})
