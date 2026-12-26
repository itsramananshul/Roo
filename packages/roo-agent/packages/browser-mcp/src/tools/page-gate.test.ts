import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, executeTool, textResult } from './framework'
import { navigate } from './navigate'
import { type PageGate, PageGateRefusal } from './page-gate'
import { run } from './run'
import { tabs } from './tabs'

const WEB = 'https://example.com/'
const FILE_A = 'file:///docs/a.html'
const FILE_B = 'file:///docs/b.html'

type Handler = (params: unknown, sessionId: string) => void

/** A browser with real histories, where a file page's links can be held. */
function fakeBrowser(first = WEB) {
  const pages = new Map<number, { history: string[]; index: number }>()
  const frames = new Map<string, string[]>()
  const loads: string[] = []
  const reads: string[] = []
  const paused = new Map<string, (go: boolean) => void>()
  const handlers = new Set<Handler>()
  let holding = false
  let detached = 0

  const urlOf = (pageId: number) => {
    const page = pages.get(pageId)
    return page?.history[page.index] ?? ''
  }
  const load = (pageId: number, url: string) => {
    const page = pages.get(pageId)
    if (!page) throw new Error(`Unknown page ${pageId}`)
    page.history = [...page.history.slice(0, page.index + 1), url]
    page.index += 1
    loads.push(url)
  }
  const open = (url: string) => {
    const pageId = pages.size + 1
    pages.set(pageId, { history: [url], index: 0 })
    loads.push(url)
    return pageId
  }
  const info = (pageId: number) =>
    pages.has(pageId)
      ? {
          pageId,
          targetId: `target-${pageId}`,
          tabId: 100 + pageId,
          url: urlOf(pageId),
          title: '',
        }
      : undefined
  const pageApi = (pageId: number) => ({
    Page: {
      getFrameTree: async () => ({
        frameTree: {
          frame: { url: urlOf(pageId) },
          childFrames: (frames.get(urlOf(pageId)) ?? []).map((url) => ({
            frame: { url },
          })),
        },
      }),
      getNavigationHistory: async () => {
        const page = pages.get(pageId)
        return {
          currentIndex: page?.index ?? 0,
          entries: (page?.history ?? []).map((url, id) => ({ id, url })),
        }
      },
      navigate: async ({ url }: { url: string }) => load(pageId, url),
      navigateToHistoryEntry: async ({ entryId }: { entryId: number }) => {
        const page = pages.get(pageId)
        if (page) page.index = entryId
      },
    },
    Runtime: {
      evaluate: async () => {
        reads.push(urlOf(pageId))
        return { result: { value: `text of ${urlOf(pageId)}` } }
      },
    },
  })
  const protocol = {
    Target: {
      attachToTarget: async () => ({ sessionId: 'watch' }),
      detachFromTarget: async () => {
        detached += 1
        holding = false
      },
      createTarget: async ({ url }: { url: string }) => {
        open(url)
        return {}
      },
    },
    onSessionEvent: (_event: string, handler: Handler) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    session: () => ({
      Fetch: {
        enable: async () => {
          holding = true
        },
        continueRequest: async ({ requestId }: { requestId: string }) =>
          paused.get(requestId)?.(true),
        failRequest: async ({ requestId }: { requestId: string }) =>
          paused.get(requestId)?.(false),
      },
    }),
  }
  const session = {
    protocol,
    pages: {
      list: async () => [...pages.keys()].map(info),
      getInfo: info,
      refresh: async (pageId: number) => info(pageId),
      getSession: async (pageId: number) => ({
        targetId: `target-${pageId}`,
        sessionId: `session-${pageId}`,
        session: pageApi(pageId),
        url: urlOf(pageId),
      }),
      newPage: async (url: string) => open(url),
    },
    nav: (pageId: number) => ({
      goto: async (url: string) => load(pageId, url),
      reload: async () => loads.push(urlOf(pageId)),
      back: async () => {
        const page = pages.get(pageId)
        if (page) page.index -= 1
      },
    }),
    observe: (pageId: number) => ({
      snapshot: async () => {
        reads.push(urlOf(pageId))
        return { text: `text of ${urlOf(pageId)}`, refs: new Map() }
      },
    }),
    cdp: async (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
    ) => {
      const pageId = Number(
        (sessionId ?? String(params.targetId ?? '')).split('-')[1],
      )
      if (method === 'Target.getTargetInfo') {
        return { targetInfo: { url: urlOf(pageId) } }
      }
      if (method === 'Browser.createTab') return open(String(params.url))
      if (method === 'Page.navigate') return load(pageId, String(params.url))
      if (method === 'Runtime.evaluate') {
        reads.push(urlOf(pageId))
        return `text of ${urlOf(pageId)}`
      }
      return {}
    },
  } as unknown as BrowserSession

  open(first)
  loads.length = 0
  return {
    session,
    loads,
    reads,
    frames,
    open,
    urlOf,
    detachedWatches: () => detached,
    /** What a link, script or redirect in the page does. */
    follow(pageId: number, url: string) {
      if (!holding || !url.startsWith('file:')) return load(pageId, url)
      const requestId = `request-${paused.size}`
      paused.set(requestId, (go) => {
        if (go) load(pageId, url)
      })
      for (const handler of handlers) {
        handler({ requestId, request: { url } }, 'watch')
      }
    },
  }
}

/** Guards every file: address and Roo's page; `yes` lists what is allowed. */
function fakeGate(yes: string[] = []) {
  const asked: string[] = []
  const gate: PageGate = {
    guards: (url) => url.startsWith('file:') || url.startsWith('chrome:'),
    admit: async (url) => {
      if (!asked.includes(url)) asked.push(url)
      if (!yes.includes(url)) throw new PageGateRefusal(`no to ${url}`)
      return undefined
    },
  }
  return { gate, asked }
}

const readPage = defineTool({
  name: 'read',
  description: '',
  input: z.object({ page: z.number() }),
  handler: async (args, ctx) => {
    const { text } = await ctx.session.observe(args.page).snapshot()
    return textResult(text)
  },
})

function textOf(result: { content: unknown[] }) {
  return JSON.stringify(result.content)
}

describe('page gate', () => {
  it('opens a guarded address only after a yes', async () => {
    for (const [def, args] of [
      [navigate, { page: 1, url: FILE_A }],
      [tabs, { action: 'new', url: FILE_A }],
      [run, { code: `await browser.nav(1).goto('${FILE_A}')` }],
      [run, { code: `await browser.pages.newPage('${FILE_A}')` }],
      [
        run,
        {
          code: `await browser.cdp('Browser.createTab', { url: '${FILE_A}' })`,
        },
      ],
      [
        run,
        {
          code: `await browser.cdp('Page.navigate', { url: '${FILE_A}' }, 'session-1')`,
        },
      ],
      [
        run,
        {
          code: `const { session } = await browser.pages.getSession(1); await session.Page.navigate({ url: '${FILE_A}' })`,
        },
      ],
      [
        run,
        {
          code: `await browser.protocol.Target.createTarget({ url: '${FILE_A}' })`,
        },
      ],
    ] as const) {
      const label = JSON.stringify(args)
      const refused = fakeBrowser()
      const no = fakeGate()
      const result = await executeTool(def, args, {
        session: refused.session,
        pageGate: no.gate,
      })
      expect(result.isError, label).toBe(true)
      expect(textOf(result), label).toContain(`no to ${FILE_A}`)
      expect(no.asked, label).toEqual([FILE_A])
      expect(refused.loads, label).toEqual([])

      const allowed = fakeBrowser()
      const ok = await executeTool(def, args, {
        session: allowed.session,
        pageGate: fakeGate([FILE_A]).gate,
      })
      expect(ok.isError, label).toBeUndefined()
      expect(allowed.loads, label).toEqual([FILE_A])
    }
  })

  it('asks nothing for websites, or without a gate', async () => {
    const browser = fakeBrowser()
    const { gate, asked } = fakeGate()
    await executeTool(
      navigate,
      { page: 1, url: 'https://example.org/' },
      { session: browser.session, pageGate: gate },
    )
    expect(asked).toEqual([])

    const free = await executeTool(
      navigate,
      { page: 1, url: FILE_A },
      { session: browser.session },
    )
    expect(free.isError).toBeUndefined()
    expect(browser.loads).toEqual(['https://example.org/', FILE_A])
  })

  it('does not read a tab that already shows a guarded page', async () => {
    const browser = fakeBrowser(FILE_A)
    const { gate } = fakeGate()
    const ctx = { session: browser.session, pageGate: gate }
    for (const [def, args] of [
      [readPage, { page: 1 }],
      [run, { code: 'return await browser.observe(1).snapshot()' }],
      [
        run,
        {
          code: `return await browser.cdp('Runtime.evaluate', { expression: '1' }, 'session-1')`,
        },
      ],
      [
        run,
        {
          code: `const { session } = await browser.pages.getSession(1); return await session.Runtime.evaluate({ expression: '1' })`,
        },
      ],
    ] as const) {
      const result = await executeTool(def, args, ctx)
      expect(textOf(result)).toContain(`no to ${FILE_A}`)
    }
    expect(browser.reads).toEqual([])
  })

  it('lets the agent leave a guarded page, and asks before going back', async () => {
    const browser = fakeBrowser(FILE_A)
    const { gate, asked } = fakeGate()
    const ctx = { session: browser.session, pageGate: gate }
    const left = await executeTool(navigate, { page: 1, url: WEB }, ctx)
    expect(left.isError).toBeUndefined()
    expect(asked).toEqual([])

    const back = await executeTool(navigate, { page: 1, action: 'back' }, ctx)
    expect(back.isError).toBe(true)
    expect(browser.urlOf(1)).toBe(WEB)
  })

  it('holds a link from one file to another until the answer', async () => {
    const click = defineTool({
      name: 'act',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        // The browser starts the navigation after the click has returned.
        setTimeout(() => browser.follow(args.page, FILE_B), 20)
        return textResult('clicked')
      },
    })
    let browser = fakeBrowser(FILE_A)
    const refused = await executeTool(
      click,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate([FILE_A]).gate },
    )
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain(`no to ${FILE_B}`)
    expect(browser.loads).toEqual([])
    expect(browser.urlOf(1)).toBe(FILE_A)
    expect(browser.detachedWatches()).toBe(1)

    browser = fakeBrowser(FILE_A)
    const allowed = await executeTool(
      click,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate([FILE_A, FILE_B]).gate },
    )
    expect(allowed.isError).toBeUndefined()
    expect(browser.urlOf(1)).toBe(FILE_B)
  })

  it('puts a page back that a click took to a guarded page', async () => {
    const browser = fakeBrowser()
    const click = defineTool({
      name: 'act',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        browser.follow(args.page, 'chrome://newtab')
        return textResult('secret output')
      },
    })
    const result = await executeTool(
      click,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate().gate },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).not.toContain('secret output')
    expect(browser.urlOf(1)).toBe(WEB)
  })

  it('asks about another file shown in a frame', async () => {
    const browser = fakeBrowser(FILE_A)
    browser.frames.set(FILE_A, ['file:///private/key'])
    const { gate } = fakeGate([FILE_A])
    const result = await executeTool(
      readPage,
      { page: 1 },
      { session: browser.session, pageGate: gate },
    )
    expect(textOf(result)).toContain('no to file:///private/key')
    expect(browser.reads).toEqual([])
  })
})
