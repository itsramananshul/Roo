import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { network } from './network'
import { network_route } from './network-route'
import {
  existingPageMonitor,
  livePageMonitors,
  MONITOR_LIMITS,
} from './page-monitor'
import { performance } from './performance'

type Handler = (params: unknown, sessionId: string) => void

function fakeBrowser() {
  const handlers = new Map<string, Set<Handler>>()
  const calls: Array<{ method: string; params: unknown; sessionId?: string }> =
    []
  let tracing = false
  let epoch = 1
  const apiFor = (sessionId: string) =>
    new Proxy(
      {},
      {
        get: (_target, domain: string) =>
          new Proxy(
            {},
            {
              get: (_domain, name: string) => async (params: unknown) => {
                const method = `${domain}.${name}`
                calls.push({ method, params, sessionId })
                if (method === 'Tracing.start') {
                  if (tracing) {
                    throw new Error(
                      'Tracing has already been started (possibly in another tab)',
                    )
                  }
                  tracing = true
                }
                if (method === 'Tracing.end') {
                  tracing = false
                  for (const handler of handlers.get(
                    'Tracing.tracingComplete',
                  ) ?? []) {
                    handler({}, sessionId)
                  }
                }
                return {}
              },
            },
          ),
      },
    )
  const protocol = {
    session: (sessionId: string) => apiFor(sessionId),
    onSessionEvent: (event: string, handler: Handler) => {
      let set = handlers.get(event)
      if (!set) {
        set = new Set()
        handlers.set(event, set)
      }
      set.add(handler)
      return () => set?.delete(handler)
    },
    Target: {
      attachToTarget: async ({ targetId }: { targetId: string }) => ({
        sessionId: `monitor-${targetId}`,
      }),
      detachFromTarget: async (params: unknown) => {
        calls.push({ method: 'Target.detachFromTarget', params })
      },
      on: () => () => {},
    },
  }
  const session = {
    protocol,
    connectionEpoch: () => epoch,
    pages: {
      getSession: async (pageId: number) => ({
        targetId: `target-${pageId}`,
        sessionId: `page-${pageId}`,
        session: apiFor(`page-${pageId}`),
      }),
      getInfo: (pageId: number) => ({
        pageId,
        tabId: 100 + pageId,
        url: `https://example.test/${pageId}`,
      }),
      refresh: async (pageId: number) => ({
        url: `https://example.test/${pageId}`,
      }),
    },
  } as unknown as BrowserSession
  return {
    session,
    calls,
    setEpoch: (value: number) => {
      epoch = value
    },
  }
}

const textOf = (result: { content?: unknown }) =>
  (result.content as Array<{ text?: string }>)
    .map((item) => item.text ?? '')
    .join('\n')

describe('page monitors are kept while they have work', () => {
  it('keeps routes, capture and trace when many other pages are watched', async () => {
    const { session, calls } = fakeBrowser()
    const added = await executeTool(
      network_route,
      { page: 1, action: 'add', urlPattern: '*/order*', effect: 'block' },
      { session },
    )
    expect(added.isError).toBeFalsy()
    await executeTool(network, { page: 2, action: 'start' }, { session })
    const started = await executeTool(
      performance,
      { page: 3, action: 'start' },
      { session },
    )
    expect(started.isError).toBeFalsy()
    for (let page = 4; page <= 27; page++) {
      await executeTool(network_route, { page, action: 'list' }, { session })
    }

    const routes = await executeTool(
      network_route,
      { page: 1, action: 'list' },
      { session },
    )
    expect(textOf(routes)).toContain('*/order*')
    const capture = await executeTool(
      network,
      { page: 2, action: 'list' },
      { session },
    )
    expect(textOf(capture)).toContain('Capturing')
    const again = await executeTool(
      performance,
      { page: 3, action: 'start' },
      { session },
    )
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain('page 3')
    expect(calls.some((c) => c.method === 'Target.detachFromTarget')).toBe(true)
  })

  it('refuses a new monitor when every monitored page has active work', async () => {
    const { session } = fakeBrowser()
    for (let page = 1; page <= MONITOR_LIMITS.MONITORED_PAGES; page++) {
      const added = await executeTool(
        network_route,
        {
          page,
          action: 'add',
          urlPattern: `*/page${page}*`,
          effect: 'block',
        },
        { session },
      )
      expect(added.isError).toBeFalsy()
    }
    const refused = await executeTool(
      network_route,
      { page: 25, action: 'add', urlPattern: '*/order*', effect: 'block' },
      { session },
    )
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('Too many pages')
    expect(livePageMonitors(session)).toHaveLength(
      MONITOR_LIMITS.MONITORED_PAGES,
    )
    const kept = await executeTool(
      network_route,
      { page: 1, action: 'list' },
      { session },
    )
    expect(textOf(kept)).toContain('*/page1*')
  })

  it('does not return monitors from an old browser connection', async () => {
    const { session, setEpoch } = fakeBrowser()
    await executeTool(
      network_route,
      { page: 1, action: 'add', urlPattern: '*/order*', effect: 'block' },
      { session },
    )
    expect(await existingPageMonitor(session, 1)).toBeDefined()
    expect(livePageMonitors(session)).toHaveLength(1)
    setEpoch(2)
    expect(await existingPageMonitor(session, 1)).toBeUndefined()
    expect(livePageMonitors(session)).toHaveLength(0)
  })
})
