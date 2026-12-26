import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, executeTool, textResult } from './framework'
import { navigate } from './navigate'
import { type PageGate, PageGateRefusal } from './page-gate'
import { BROWSER_TOOLS } from './registry'
import { run } from './run'
import { tabs } from './tabs'

const WEB = 'https://example.com/'
const FILE_A = 'file:///docs/a.html'
const FILE_B = 'file:///docs/b.html'

type Handler = (params: unknown, sessionId: string) => void

/** A browser with real histories, where a file page's links can be held. */
function fakeBrowser(first = WEB) {
  const pages = new Map<number, { history: string[]; index: number }>()
  /** What the tab reports while a page is on its way, by page. */
  const reported = new Map<number, string>()
  /** Addresses that download a file instead of showing a page. */
  const files = new Set<string>()
  /** Where the browser ends up instead, for addresses it cannot open. */
  const landsOn = new Map<string, string>()
  /** Frames in a page's own process, by the page's (or frame's) address. */
  const frames = new Map<string, string[]>()
  /** Frames with a process of their own, which a page's tree leaves out. */
  const separateFrames: {
    targetId: string
    url: string
    parentFrameId?: string
  }[] = []
  /** Pages too busy to say which frames they show. */
  const busy = new Set<number>()
  const loads: string[] = []
  const reads: string[] = []
  const clicks: string[] = []
  const uploads: unknown[] = []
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
          url: reported.get(pageId) ?? urlOf(pageId),
          title: '',
        }
      : undefined
  const treeOf = (id: string, url: string) => ({
    frameTree: {
      frame: { id, url },
      childFrames: (frames.get(url) ?? []).map((child, index) => ({
        frame: { id: `${id}/${index}`, url: child },
      })),
    },
  })
  const pageApi = (pageId: number) => ({
    Page: {
      getFrameTree: async () => {
        if (busy.has(pageId)) throw new Error('no answer')
        return treeOf(`target-${pageId}`, urlOf(pageId))
      },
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
  const rawCommand = async (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> => {
    const pageId = Number(
      (sessionId ?? String(params.targetId ?? '')).split('-')[1],
    )
    if (method === 'Target.getTargets') {
      return {
        targetInfos: separateFrames.map((frame) => ({
          type: 'iframe',
          ...frame,
        })),
      }
    }
    if (method === 'Target.attachToTarget') {
      return { sessionId: String(params.targetId) }
    }
    if (method === 'Page.getFrameTree') {
      const frame = separateFrames.find((f) => f.targetId === sessionId)
      if (!frame) throw new Error('No session')
      return treeOf(frame.targetId, frame.url)
    }
    const separate = separateFrames.find(
      (frame) => frame.targetId === (params.targetId ?? sessionId),
    )
    if (method === 'Target.getTargetInfo' && separate) {
      return { targetInfo: { type: 'iframe', ...separate } }
    }
    if (method === 'Target.getTargetInfo') {
      return { targetInfo: info(pageId) }
    }
    if (method === 'Page.getNavigationHistory') {
      return await pageApi(pageId).Page.getNavigationHistory()
    }
    if (method === 'DOM.setFileInputFiles') uploads.push(params.files)
    if (method === 'Input.dispatchDragEvent') uploads.push(params.data)
    if (method === 'Browser.createTab') return open(String(params.url))
    if (method === 'Page.navigate') return load(pageId, String(params.url))
    if (method === 'Runtime.evaluate') {
      reads.push(urlOf(pageId))
      return `text of ${urlOf(pageId)}`
    }
    return {}
  }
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
      newPage: async (url: string) => open(landsOn.get(url) ?? url),
      // Private in the real class, but there all the same.
      cdp: { rawSend: rawCommand },
    },
    nav: (pageId: number) => ({
      goto: async (url: string) => {
        if (files.has(url)) return { complete: true, download: true }
        load(pageId, url)
        return { complete: true }
      },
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
      // The page's own session stands in for frames it has not attached to.
      frameSession: async () => pageApi(pageId),
    }),
    input: (pageId: number) => ({
      click: async () => clicks.push(urlOf(pageId)),
      scroll: async () => {},
      uploadFile: async (_ref: string, paths: string[]) => uploads.push(paths),
    }),
    screenshot: async (pageId: number) => {
      reads.push(urlOf(pageId))
      return `picture of ${urlOf(pageId)}`
    },
    connection: {
      // The socket itself, which a script must not get.
      ws: { send: () => reads.push('socket') },
      rawSend: rawCommand,
    },
    cdp: rawCommand,
  } as unknown as BrowserSession

  open(first)
  loads.length = 0
  return {
    session,
    loads,
    reads,
    clicks,
    uploads,
    frames,
    separateFrames,
    busy,
    files,
    landsOn,
    reported,
    goBack(pageId: number) {
      const page = pages.get(pageId)
      if (page) page.index -= 1
    },
    open,
    urlOf,
    detachedWatches: () => detached,
    /** What a link, script or redirect in the page does. */
    follow(pageId: number, url: string, frameId = `target-${pageId}`) {
      if (!holding || !url.startsWith('file:')) return load(pageId, url)
      const requestId = `request-${paused.size}`
      paused.set(requestId, (go) => {
        if (go) load(pageId, url)
      })
      for (const handler of handlers) {
        handler({ requestId, request: { url }, frameId }, 'watch')
      }
    },
  }
}

const SETTINGS = 'chrome://settings/'
const NEW_TAB = 'chrome://newtab/'
const ROO_SETTINGS = 'chrome://roo/settings'

/**
 * Guards every file: address and Roo's settings, and changes in the browser's
 * settings and the new tab page; `yes` lists what is allowed. Scripts are,
 * unless told otherwise.
 */
function fakeGate(yes: string[] = [], { code = true } = {}) {
  const asked: string[] = []
  const sent: { files: readonly string[]; site?: string }[] = []
  const embedded: (string | undefined)[] = []
  const gate: PageGate = {
    guards: (url, purpose) =>
      url === SETTINGS || url === NEW_TAB
        ? purpose === 'change'
        : url.startsWith('file:') || url.startsWith('chrome:'),
    admit: async (url, options) => {
      if (options?.embeddedIn) embedded.push(options.embeddedIn)
      if (!asked.includes(url)) asked.push(url)
      if (!yes.includes(url)) throw new PageGateRefusal(`no to ${url}`)
      return undefined
    },
    admitFiles: async (files, options) => {
      sent.push({ files, site: options?.site })
      const no = files.find((file) => !yes.includes(file))
      if (no) throw new PageGateRefusal(`no to sending ${no}`)
      return undefined
    },
    admitCode: async () => {
      if (!code) throw new PageGateRefusal('no to scripts')
      return undefined
    },
  }
  return { gate, asked, embedded, sent }
}

const readPage = defineTool({
  name: 'read',
  description: '',
  input: z.object({ page: z.number() }),
  annotations: { readOnlyHint: true },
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
      [run, { code: 'return await browser.screenshot(1)' }],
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
        browser.follow(args.page, ROO_SETTINGS)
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

  it('asks about a file framed by a page whose address needs no yes', async () => {
    // An allowed file can open such pages and put another file in them.
    for (const url of ['about:blank', 'data:text/html,x', 'blob:null/2f1c']) {
      const browser = fakeBrowser(url)
      browser.frames.set(url, ['about:srcdoc', FILE_B])
      const { gate, asked } = fakeGate()
      const result = await executeTool(
        readPage,
        { page: 1 },
        { session: browser.session, pageGate: gate },
      )
      expect(textOf(result), url).toContain(`no to ${FILE_B}`)
      expect(asked, url).toEqual([FILE_B])
      expect(browser.reads, url).toEqual([])
    }
  })

  it('asks about files in frames that have their own process', async () => {
    const frame = (targetId: string, url: string, parentFrameId?: string) => ({
      targetId,
      url,
      parentFrameId,
    })
    for (const [label, separate] of [
      ['in the page', [frame('b', FILE_B, 'target-1')]],
      [
        'in its own kind',
        [frame('b', FILE_B, 'a'), frame('a', 'data:,', 'target-1')],
      ],
      ['of unknown origin', [frame('b', FILE_B)]],
      ['inside such a frame', [frame('a', 'data:text/html,b', 'target-1')]],
    ] as const) {
      const browser = fakeBrowser(FILE_A)
      browser.separateFrames.push(...separate)
      browser.frames.set('data:text/html,b', [FILE_B])
      const { gate, asked } = fakeGate([FILE_A])
      const result = await executeTool(
        readPage,
        { page: 1 },
        { session: browser.session, pageGate: gate },
      )
      expect(textOf(result), label).toContain(`no to ${FILE_B}`)
      expect(asked, label).toEqual([FILE_A, FILE_B])
      expect(browser.reads, label).toEqual([])
    }
  })

  it('keeps scripts out of a file framed inside such a frame', async () => {
    const browser = fakeBrowser(FILE_A)
    browser.separateFrames.push({ targetId: 'a', url: 'data:text/html,b' })
    browser.frames.set('data:text/html,b', [FILE_B])
    const { gate, asked } = fakeGate([FILE_A])
    const result = await executeTool(
      run,
      { code: `return await browser.cdp('Runtime.evaluate', {}, 'a')` },
      { session: browser.session, pageGate: gate },
    )
    expect(textOf(result)).toContain(`no to ${FILE_B}`)
    expect(asked).toEqual([FILE_B])
    expect(browser.reads).toEqual([])
  })

  it('says that a call was carried out when only its result is held back', async () => {
    const browser = fakeBrowser('about:blank')
    const click = defineTool({
      name: 'act',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        browser.busy.add(args.page)
        return textResult('clicked')
      },
    })
    const result = await executeTool(
      click,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate().gate },
    )
    expect(textOf(result)).toContain('was carried out')
  })

  it('does not ask about the frames of a page it had to leave', async () => {
    const browser = fakeBrowser('about:blank')
    browser.frames.set(FILE_A, [FILE_B])
    const click = defineTool({
      name: 'act',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        browser.follow(args.page, FILE_A)
        return textResult('clicked')
      },
    })
    const { gate, asked } = fakeGate()
    await executeTool(
      click,
      { page: 1 },
      { session: browser.session, pageGate: gate },
    )
    expect(asked).toEqual([FILE_A])
  })

  it("leaves the frames of other pages out of a page's questions", async () => {
    const browser = fakeBrowser('about:blank')
    browser.separateFrames.push({
      targetId: 'b',
      url: FILE_B,
      parentFrameId: 'target-2',
    })
    const { gate, asked } = fakeGate()
    const result = await executeTool(
      readPage,
      { page: 1 },
      { session: browser.session, pageGate: gate },
    )
    expect(result.isError).toBeUndefined()
    expect(asked).toEqual([])
  })

  it('does not read a page whose frames it cannot tell', async () => {
    const blank = fakeBrowser('about:blank')
    // Sent on to a slow site before it ever had a page of its own.
    const fresh = fakeBrowser('')
    fresh.reported.set(1, WEB)
    for (const browser of [blank, fresh]) {
      browser.busy.add(1)
      const result = await executeTool(
        readPage,
        { page: 1 },
        { session: browser.session, pageGate: fakeGate().gate },
      )
      expect(textOf(result)).toContain('cannot tell yet')
      expect(browser.reads).toEqual([])
    }

    // The browser keeps files out of websites, so these need no answer.
    const site = fakeBrowser(WEB)
    site.busy.add(1)
    const result = await executeTool(
      readPage,
      { page: 1 },
      { session: site.session, pageGate: fakeGate().gate },
    )
    expect(result.isError).toBeUndefined()
  })

  it('withholds what was read when a frame shows a file meanwhile', async () => {
    const browser = fakeBrowser('about:blank')
    const slowRead = defineTool({
      name: 'video',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async () => {
        browser.separateFrames.push({
          targetId: 'b',
          url: FILE_B,
          parentFrameId: 'target-1',
        })
        return textResult('secret picture')
      },
    })
    const result = await executeTool(
      slowRead,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate().gate },
    )
    expect(textOf(result)).toContain(`no to ${FILE_B}`)
    expect(textOf(result)).not.toContain('secret picture')
  })

  it('lets the agent answer a dialog that keeps a page from answering', async () => {
    const browser = fakeBrowser('about:blank')
    browser.busy.add(1)
    const dialog = defineTool({
      name: 'dialog',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        browser.busy.delete(args.page)
        return textResult('accepted')
      },
    })
    const result = await executeTool(
      dialog,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate().gate },
    )
    expect(textOf(result)).toContain('accepted')
  })

  it('judges a page by what it still shows while it goes elsewhere', async () => {
    const look = defineTool({
      name: 'screenshot',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args, ctx) =>
        textResult(String(await ctx.session.screenshot(args.page))),
    })
    // Sent to a slow site: the tab reports the site, its history the file.
    const leaving = fakeBrowser(FILE_A)
    leaving.reported.set(1, WEB)
    // Sent back to a slow site: the other way round.
    const goingBack = fakeBrowser(WEB)
    goingBack.follow(1, FILE_A)
    goingBack.goBack(1)
    goingBack.reported.set(1, FILE_A)

    for (const browser of [leaving, goingBack]) {
      for (const [def, args] of [
        [look, { page: 1 }],
        [run, { code: 'return await browser.screenshot(1)' }],
        [
          run,
          {
            code: `return await browser.cdp('Runtime.evaluate', {}, 'session-1')`,
          },
        ],
      ] as const) {
        const { gate, asked } = fakeGate()
        const result = await executeTool(def, args, {
          session: browser.session,
          pageGate: gate,
        })
        expect(textOf(result)).toContain(`no to ${FILE_A}`)
        expect(asked).toEqual([FILE_A])
      }
      expect(browser.reads).toEqual([])
    }
  })

  it('withholds what was read when the page moves to a file meanwhile', async () => {
    const browser = fakeBrowser()
    const slowRead = defineTool({
      name: 'video',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        browser.follow(args.page, FILE_A)
        return textResult('secret picture')
      },
    })
    const result = await executeTool(
      slowRead,
      { page: 1 },
      { session: browser.session, pageGate: fakeGate().gate },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).not.toContain('secret picture')
  })

  it('looks at the page again after the user has thought about it', async () => {
    const browser = fakeBrowser(FILE_A)
    const { gate } = fakeGate([FILE_A])
    const result = await executeTool(
      readPage,
      { page: 1 },
      {
        session: browser.session,
        pageGate: {
          ...gate,
          admit: async (url, options) => {
            if (url === FILE_A) browser.follow(1, FILE_B)
            return await gate.admit(url, options)
          },
        },
      },
    )
    expect(textOf(result)).toContain(`no to ${FILE_B}`)
    expect(browser.reads).toEqual([])
  })

  it('gives scripts no way to the connection behind the checks', async () => {
    const browser = fakeBrowser(FILE_A)
    const ctx = { session: browser.session, pageGate: fakeGate().gate }
    for (const code of [
      `return await browser.pages.cdp.rawSend('Runtime.evaluate', {}, 'session-1')`,
      `return await Object.getOwnPropertyDescriptor(browser.pages, 'cdp').value.rawSend('Runtime.evaluate', {}, 'session-1')`,
      `return browser.connection.ws.send('{}')`,
      `return await browser.connection.rawSend('Runtime.evaluate', {}, 'session-1')`,
    ]) {
      const result = await executeTool(run, { code }, ctx)
      expect(result.isError, code).toBe(true)
    }
    expect(browser.reads).toEqual([])
  })

  it('runs a script only after a yes to scripts', async () => {
    const browser = fakeBrowser()
    const ran = globalThis as { scriptRan?: boolean }
    const code = 'globalThis.scriptRan = true; return 1'
    const refused = await executeTool(
      run,
      { code },
      {
        session: browser.session,
        pageGate: fakeGate([], { code: false }).gate,
      },
    )
    expect(textOf(refused)).toContain('no to scripts')
    expect(ran.scriptRan).toBeUndefined()

    const free = await executeTool(run, { code }, { session: browser.session })
    expect(free.isError).toBeUndefined()
    expect(ran.scriptRan).toBe(true)
    delete ran.scriptRan
  })

  it('names the page around a frame that loads while a call runs', async () => {
    const browser = fakeBrowser(FILE_A)
    const reload = defineTool({
      name: 'act',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args) => {
        browser.follow(args.page, FILE_B, 'frame-7')
        return textResult('reloaded')
      },
    })
    const { gate, embedded } = fakeGate([FILE_A, FILE_B])
    await executeTool(
      reload,
      { page: 1 },
      { session: browser.session, pageGate: gate },
    )
    expect(embedded).toEqual([FILE_A])
  })

  it('does not ask about the page a tab stays on during a download', async () => {
    const browser = fakeBrowser(FILE_A)
    const file = 'https://example.com/file.zip'
    browser.files.add(file)
    const { gate, asked } = fakeGate()
    const result = await executeTool(
      navigate,
      { page: 1, url: file },
      { session: browser.session, pageGate: gate },
    )
    expect(asked).toEqual([])
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toContain('downloads it instead')
    expect(browser.reads).toEqual([])
  })

  it('says so when the browser shows a new tab page instead', async () => {
    const browser = fakeBrowser()
    browser.landsOn.set('/docs/a.html', NEW_TAB)
    const { gate, asked } = fakeGate()
    const ctx = { session: browser.session, pageGate: gate }
    const failed = await executeTool(
      tabs,
      { action: 'new', url: '/docs/a.html' },
      ctx,
    )
    expect(textOf(failed)).toContain('could not open that address')

    for (const url of [NEW_TAB, 'about:newtab']) {
      browser.landsOn.set(url, NEW_TAB)
      const wanted = await executeTool(tabs, { action: 'new', url }, ctx)
      expect(wanted.isError, url).toBeUndefined()
      expect(textOf(wanted), url).not.toContain('could not open')
    }
    expect(asked).toEqual([])
  })

  it('asks before any tool hands local files to a page', async () => {
    const files = [import.meta.path, import.meta.dir]
    const takers = BROWSER_TOOLS.filter((tool) => 'files' in tool.input.shape)
    expect(takers.map((tool) => tool.name).sort()).toEqual([
      'drop',
      'file_chooser',
      'upload',
    ])
    for (const tool of takers) {
      const browser = fakeBrowser()
      const args = {
        page: 1,
        ref: 'e1',
        ...(tool.name === 'file_chooser' && { action: 'open' }),
      }
      for (const [given, expected] of [
        [{ files }, files],
        [{ file: files[0] }, [files[0]]],
      ] as const) {
        const { gate, sent } = fakeGate()
        const result = await executeTool(
          tool,
          { ...args, ...given },
          { session: browser.session, pageGate: gate },
        )
        expect(textOf(result), tool.name).toContain('no to sending')
        // One question for all of them.
        expect(sent, tool.name).toEqual([
          { files: [...expected], site: 'example.com' },
        ])
      }
      expect(browser.uploads, tool.name).toEqual([])
    }
  })

  it('asks before a script hands local files to a page', async () => {
    const file = import.meta.path
    for (const code of [
      `await browser.input(1).uploadFile('e1', ['${file}'])`,
      `await browser.cdp('DOM.setFileInputFiles', { files: ['${file}'] }, 'session-1')`,
      `await browser.cdp('Input.dispatchDragEvent', { data: { files: ['${file}'] } }, 'session-1')`,
      `await browser.connection.rawSend('DOM.setFileInputFiles', { files: ['${file}'] }, 'session-1')`,
    ]) {
      const browser = fakeBrowser()
      const no = fakeGate()
      const refused = await executeTool(
        run,
        { code },
        { session: browser.session, pageGate: no.gate },
      )
      expect(textOf(refused), code).toContain(`no to sending ${file}`)
      expect(no.sent, code).toEqual([{ files: [file], site: 'example.com' }])
      expect(browser.uploads, code).toEqual([])

      await executeTool(
        run,
        { code },
        { session: browser.session, pageGate: fakeGate([file]).gate },
      )
      expect(browser.uploads, code).toHaveLength(1)
    }
  })

  it('asks again when the page moves to another site meanwhile', async () => {
    const browser = fakeBrowser()
    const { gate, sent } = fakeGate([import.meta.path])
    const upload = defineTool({
      name: 'upload',
      description: '',
      input: z.object({ page: z.number(), file: z.string() }),
      handler: async () => textResult('sent'),
    })
    await executeTool(
      upload,
      { page: 1, file: import.meta.path },
      {
        session: browser.session,
        pageGate: {
          ...gate,
          admitFiles: async (files, options) => {
            if (sent.length === 0) browser.follow(1, 'https://other.example/')
            return await gate.admitFiles(files, options)
          },
        },
      },
    )
    expect(sent.map(({ site }) => site)).toEqual([
      'example.com',
      'other.example',
    ])
  })

  it('does not ask about files that are not there', async () => {
    const browser = fakeBrowser()
    const { gate, sent } = fakeGate()
    const upload = BROWSER_TOOLS.find((tool) => tool.name === 'upload')
    if (!upload) throw new Error('no upload tool')
    const result = await executeTool(
      upload,
      { page: 1, ref: 'e1', file: '/no/such/file.pdf' },
      { session: browser.session, pageGate: gate },
    )
    expect(textOf(result)).toContain('not found on this computer')
    expect(sent).toEqual([])
  })

  it("asks before a change in the browser's settings, not before a look", async () => {
    const act = defineTool({
      name: 'act',
      description: '',
      input: z.object({ page: z.number(), kind: z.string() }),
      handler: async (args, ctx) => {
        await ctx.session.input(args.page).click('e1')
        return textResult('clicked')
      },
    })
    const evaluate = defineTool({
      name: 'evaluate',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async () => textResult('ran'),
    })
    const browser = fakeBrowser(SETTINGS)
    for (const [def, args] of [
      [act, { page: 1, kind: 'click' }],
      [act, { page: 1, kind: 'press' }],
      [evaluate, { page: 1 }],
      [run, { code: `await browser.input(1).click('e1')` }],
      [
        run,
        {
          code: `const { session } = await browser.pages.getSession(1); await session.Runtime.evaluate({ expression: '1' })`,
        },
      ],
      [navigate, { page: 1, url: 'javascript:void 0' }],
    ] as const) {
      const result = await executeTool(def, args, {
        session: browser.session,
        pageGate: fakeGate().gate,
      })
      expect(textOf(result), JSON.stringify(args)).toContain(
        `no to ${SETTINGS}`,
      )
    }
    expect(browser.clicks).toEqual([])

    for (const [def, args] of [
      [readPage, { page: 1 }],
      [navigate, { page: 1, action: 'reload' }],
      [run, { code: 'await browser.input(1).scroll()' }],
      [run, { code: 'return await browser.observe(1).snapshot()' }],
    ] as const) {
      const { gate, asked } = fakeGate()
      const result = await executeTool(def, args, {
        session: browser.session,
        pageGate: gate,
      })
      expect(result.isError, JSON.stringify(args)).toBeUndefined()
      expect(asked).toEqual([])
    }
  })
})
