import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { performance } from './performance'
import { tabs } from './tabs'

type Handler = (params: unknown, sessionId: string) => void

function fakeBrowser() {
  const handlers = new Map<string, Set<Handler>>()
  const calls: Array<{ method: string; params: unknown; sessionId?: string }> =
    []
  let tracing = false
  const behavior = { failEnd: false, failDetach: false, fireComplete: true }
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
                  if (behavior.failEnd) throw new Error('Tracing.end failed')
                  tracing = false
                  if (!behavior.fireComplete) return {}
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
      // Chromium ends a trace when the session that started it detaches.
      detachFromTarget: async () => {
        if (behavior.failDetach) throw new Error('No session with given id')
        tracing = false
      },
      on: () => () => {},
    },
  }
  const session = {
    protocol,
    connectionEpoch: () => 1,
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
  const complete = () => {
    for (const handler of handlers.get('Tracing.tracingComplete') ?? []) {
      handler({}, 'monitor-target-1')
    }
  }
  return { session, calls, behavior, complete }
}

const textOf = (result: { content?: unknown }) =>
  (result.content as Array<{ text?: string }>)
    .map((item) => item.text ?? '')
    .join('\n')

describe('a performance trace when its tab goes back to the user', () => {
  it('is ended on handoff so another tab can record', async () => {
    const { session, calls } = fakeBrowser()
    const caller = { id: 'conversation:a', label: 'a', grantedTabIds: [101] }
    const other = { id: 'conversation:b', label: 'b', grantedTabIds: [102] }
    const started = await executeTool(
      performance,
      { page: 1, action: 'start' },
      { session, caller },
    )
    expect(started.isError).toBeFalsy()
    const back = await executeTool(
      tabs,
      { action: 'handoff', page: 1 },
      { session, caller },
    )
    expect(back.isError).toBeFalsy()
    expect(calls.some((c) => c.method === 'Tracing.end')).toBe(true)
    expect(textOf(back)).toContain('performance recording was stopped')
    const next = await executeTool(
      performance,
      { page: 2, action: 'start' },
      { session, caller: other },
    )
    expect(next.isError).toBeFalsy()
    expect(textOf(next)).toContain('Recording a performance trace of page 2')
  })

  it('names the recording page when the browser refuses another trace', async () => {
    const { session } = fakeBrowser()
    await executeTool(performance, { page: 1, action: 'start' }, { session })
    const refused = await executeTool(
      performance,
      { page: 2, action: 'start' },
      { session },
    )
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('already been started')
    expect(textOf(refused)).toContain('page 1')
  })

  it('keeps the page painting until its last events are in', async () => {
    const { session, calls, behavior, complete } = fakeBrowser()
    const turnedOff = () =>
      calls.filter(
        (c) =>
          c.method === 'Emulation.setFocusEmulationEnabled' &&
          (c.params as { enabled: boolean }).enabled === false,
      ).length
    await executeTool(performance, { page: 1, action: 'start' }, { session })
    behavior.fireComplete = false
    const first = executeTool(
      performance,
      { page: 1, action: 'stop' },
      { session },
    )
    while (!calls.some((c) => c.method === 'Tracing.end')) await Bun.sleep(1)
    const second = await executeTool(
      performance,
      { page: 1, action: 'stop' },
      { session },
    )
    expect(second.isError).toBe(true)
    expect(turnedOff()).toBe(0)
    complete()
    expect((await first).isError).toBeFalsy()
    expect(turnedOff()).toBe(1)
  })

  it('is ended another way when the browser refuses to stop it', async () => {
    const { session, behavior } = fakeBrowser()
    const caller = { id: 'conversation:a', label: 'a', grantedTabIds: [101] }
    await executeTool(
      performance,
      { page: 1, action: 'start' },
      { session, caller },
    )
    behavior.failEnd = true
    const back = await executeTool(
      tabs,
      { action: 'handoff', page: 1 },
      { session, caller },
    )
    expect(back.isError).toBeFalsy()
    expect(textOf(back)).toContain('performance recording was stopped')
    for (const page of [2, 1]) {
      behavior.failEnd = false
      const next = await executeTool(
        performance,
        { page, action: 'start' },
        { session },
      )
      expect(next.isError).toBeFalsy()
      await executeTool(performance, { page, action: 'stop' }, { session })
    }
  })

  it('says so when it cannot be ended at all', async () => {
    const { session, behavior } = fakeBrowser()
    const caller = { id: 'conversation:a', label: 'a', grantedTabIds: [101] }
    await executeTool(
      performance,
      { page: 1, action: 'start' },
      { session, caller },
    )
    behavior.failEnd = true
    behavior.failDetach = true
    const back = await executeTool(
      tabs,
      { action: 'handoff', page: 1 },
      { session, caller },
    )
    expect(back.isError).toBeFalsy()
    expect(textOf(back)).not.toContain('performance recording was stopped')
    expect(textOf(back)).toContain('performance recording could not be stopped')
  })

  it('does not wait long for a trace that will not flush on handoff', async () => {
    const { session, behavior } = fakeBrowser()
    const caller = { id: 'conversation:a', label: 'a', grantedTabIds: [101] }
    await executeTool(
      performance,
      { page: 1, action: 'start' },
      { session, caller },
    )
    behavior.fireComplete = false
    const started = Date.now()
    const back = await executeTool(
      tabs,
      { action: 'handoff', page: 1 },
      { session, caller },
    )
    expect(back.isError).toBeFalsy()
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(textOf(back)).toContain('performance recording was stopped')
  })
})

describe('a performance trace of a caller without its own tabs', () => {
  const emulation = (calls: ReturnType<typeof fakeBrowser>['calls']) =>
    calls
      .filter((c) => c.method === 'Emulation.setFocusEmulationEnabled')
      .map((c) => (c.params as { enabled: boolean }).enabled)

  it('keeps the tab painting until the recording has really ended', async () => {
    const { session, calls, behavior } = fakeBrowser()
    const run = (action: string) =>
      executeTool(performance, { page: 1, action }, { session })
    await run('start')
    behavior.failEnd = true
    expect((await run('stop')).isError).toBe(true)
    expect((await run('start')).isError).toBe(true)
    expect(emulation(calls)).toEqual([true])
    behavior.failEnd = false
    expect((await run('stop')).isError).toBeFalsy()
    expect(emulation(calls)).toEqual([true, false])
  })
})
