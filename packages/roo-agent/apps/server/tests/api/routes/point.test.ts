import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { createPointRoutes } from '../../../src/api/routes/point'

/** A tab whose CDP calls all succeed; page events are fired by `emit`. */
function fakeBrowser() {
  const handlers = new Map<string, Set<(params: unknown) => void>>()
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const protocol = new Proxy(
    {},
    {
      get: (_target, domain: string) =>
        new Proxy(
          {},
          {
            get:
              (_inner, name: string) =>
              async (params: Record<string, unknown> = {}) => {
                const method = `${domain}.${name}`
                calls.push({ method, params })
                if (method === 'Page.getFrameTree') {
                  return { frameTree: { frame: { id: 'F1' } } }
                }
                return {}
              },
          },
        ),
    },
  )
  const browserSession = {
    pages: {
      resolveTabIds: async (tabIds: number[]) =>
        new Map(tabIds.filter((id) => id === 7).map((id) => [id, 70])),
      getSession: async () => ({ session: protocol, sessionId: 'S1' }),
    },
    pageUi: {
      onPageEvent: (
        _pageId: number,
        method: string,
        handler: (params: unknown) => void,
      ) => {
        const set = handlers.get(method) ?? new Set()
        set.add(handler)
        handlers.set(method, set)
        return () => set.delete(handler)
      },
    },
  } as unknown as BrowserSession
  const emit = (method: string, params: unknown) => {
    for (const handler of handlers.get(method) ?? []) handler(params)
  }
  const inspecting = () =>
    calls.some(
      (call) =>
        call.method === 'Overlay.setInspectMode' &&
        call.params.mode === 'searchForNode',
    )
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1)
  }
  return { browserSession, emit, inspecting, until, handlers }
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('point routes', () => {
  it('starts a pick, reports waiting, then the outcome', async () => {
    const browser = fakeBrowser()
    const app = createPointRoutes({ browserSession: browser.browserSession })

    const started = await app.request(
      '/start',
      json({ tabId: 7, prompt: 'the broken chart' }),
    )
    expect(started.status).toBe(201)
    const { pickId } = (await started.json()) as { pickId: string }

    const waiting = await app.request(`/${pickId}`)
    expect(await waiting.json()).toMatchObject({ status: 'waiting' })

    await browser.until(browser.inspecting)
    browser.emit('Overlay.inspectModeCanceled', {})
    await browser.until(
      () =>
        (browser.handlers.get('Overlay.inspectModeCanceled')?.size ?? 0) === 0,
    )
    const done = await app.request(`/${pickId}`)
    expect(await done.json()).toMatchObject({ status: 'cancelled' })
  })

  it('reports a pick replaced by another as cancelled, not missing', async () => {
    const browser = fakeBrowser()
    const app = createPointRoutes({ browserSession: browser.browserSession })
    const first = (await (
      await app.request('/start', json({ tabId: 7 }))
    ).json()) as { pickId: string }
    await browser.until(browser.inspecting)

    const second = await app.request('/start', json({ tabId: 7 }))
    expect(second.status).toBe(201)

    const old = await app.request(`/${first.pickId}`)
    expect(old.status).toBe(200)
    expect(await old.json()).toMatchObject({
      status: 'cancelled',
      reason: 'Replaced by another pick.',
    })
  })

  it('ends a pick nobody polls for a while', async () => {
    const browser = fakeBrowser()
    const app = createPointRoutes({
      browserSession: browser.browserSession,
      idleMs: 20,
    } as Parameters<typeof createPointRoutes>[0])
    const { pickId } = (await (
      await app.request('/start', json({ tabId: 7 }))
    ).json()) as { pickId: string }
    await browser.until(browser.inspecting)
    await browser.until(
      () =>
        (browser.handlers.get('Overlay.inspectNodeRequested')?.size ?? 0) === 0,
    )
    expect(
      browser.handlers.get('Overlay.inspectNodeRequested')?.size ?? 0,
    ).toBe(0)
    expect(await (await app.request(`/${pickId}`)).json()).toMatchObject({
      status: 'cancelled',
      reason: 'Stopped.',
    })
  })

  it('cancels the running pick', async () => {
    const browser = fakeBrowser()
    const app = createPointRoutes({ browserSession: browser.browserSession })
    const { pickId } = (await (
      await app.request('/start', json({ tabId: 7 }))
    ).json()) as { pickId: string }
    await browser.until(browser.inspecting)

    const cancelled = await app.request(`/${pickId}/cancel`, { method: 'POST' })
    expect(cancelled.status).toBe(200)
    await browser.until(
      () =>
        (browser.handlers.get('Overlay.inspectNodeRequested')?.size ?? 0) === 0,
    )
    expect(await (await app.request(`/${pickId}`)).json()).toMatchObject({
      status: 'cancelled',
      reason: 'Stopped.',
    })
  })

  it('refuses a tab that is not available, and unknown picks', async () => {
    const browser = fakeBrowser()
    const app = createPointRoutes({ browserSession: browser.browserSession })
    expect((await app.request('/start', json({ tabId: 99 }))).status).toBe(404)
    expect((await app.request(`/${crypto.randomUUID()}`)).status).toBe(404)
  })
})
