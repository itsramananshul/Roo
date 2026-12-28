import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool, executeTool, pageHoldGuard, textResult } from './framework'
import { navigate } from './navigate'
import {
  createBrowserOutputFileAccess,
  recordBrowserOutputFile,
  withBrowserOutputFileAccess,
} from './output-file'
import { type PageGate, PageGateRefusal } from './page-gate'
import { run } from './run'
import { tabs } from './tabs'

const WEB = 'https://example.com/'
const FILE_A = 'file:///docs/a.html'
const FILE_B = 'file:///docs/b.html'
const PHOTO = 'file:///docs/photo.png'
const KEY = 'file:///private/key.png'

interface Handler {
  on: string
  handler: (params: unknown, sessionId: string) => void
}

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
  /** Files a page shows besides its frames, by its address. */
  const parts = new Map<string, string[]>()
  /** Those of them that have arrived, by page. */
  const arrived = new Map<number, Set<string>>()
  /** Files that were held and not let through; the browser lists them too. */
  const refused = new Set<string>()
  /** Files a page has painted and dropped: only its traffic told of them. */
  const painted = new Set<number>()
  /** Pages too busy to say which frames they show. */
  const busy = new Set<number>()
  /** Pages the browser put to sleep: they answer once they are loaded again. */
  const asleep = new Set<number>()
  const loads: string[] = []
  const reads: string[] = []
  const clicks: string[] = []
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
    show(pageId, url)
  }
  const open = (url: string) => {
    const pageId = pages.size + 1
    pages.set(pageId, { history: [url], index: 0 })
    loads.push(url)
    show(pageId, url)
    return pageId
  }
  const emit = (event: string, params: unknown) => {
    for (const { on, handler } of [...handlers]) {
      if (on === event) handler(params, 'watch')
    }
  }
  /** The page asks for what it shows; a held file waits for the answer. */
  const show = (pageId: number, url: string) => {
    arrived.set(pageId, new Set())
    const loaderId = `${pageId} ${loads.length}`
    emit('Page.frameNavigated', { frame: { url, loaderId } })
    for (const file of parts.get(url) ?? []) showPart(pageId, file)
  }
  const showPart = (pageId: number, file: string, held = holding) => {
    const here = arrived.get(pageId)
    const requestId = `request-${paused.size}`
    const type = 'Image'
    emit('Network.requestWillBeSent', {
      requestId,
      type,
      request: { url: file },
    })
    const finish = (go: boolean) => {
      if (go) here?.add(file)
      else refused.add(file)
      emit(go ? 'Network.responseReceived' : 'Network.loadingFailed', {
        requestId,
        ...(go && { type, response: { url: file } }),
      })
    }
    paused.set(requestId, finish)
    if (!held) finish(true)
    else {
      emit('Fetch.requestPaused', {
        requestId,
        request: { url: file },
        resourceType: type,
        frameId: `target-${pageId}`,
      })
    }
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
        if (busy.has(pageId) || asleep.has(pageId)) throw new Error('no answer')
        return treeOf(`target-${pageId}`, urlOf(pageId))
      },
      getResourceTree: async () => ({
        frameTree: {
          resources: [
            { url: urlOf(pageId), type: 'Document' },
            ...[...(arrived.get(pageId) ?? [])]
              .filter(() => !painted.has(pageId))
              .map((url) => ({ url, type: 'Image' })),
            ...[...refused].map((url) => ({
              url,
              type: 'Image',
              canceled: true,
              contentSize: 0,
            })),
          ],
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
        show(pageId, urlOf(pageId))
      },
    },
    DOMSnapshot: {
      captureSnapshot: async () => ({
        strings: painted.has(pageId) ? ['CANVAS'] : [],
      }),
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
    if (method === 'Browser.createTab') return open(String(params.url))
    if (method === 'Page.navigate') return load(pageId, String(params.url))
    if (method === 'Page.navigateToHistoryEntry') {
      const page = pages.get(pageId)
      if (page) page.index = Number(params.entryId)
      return show(pageId, urlOf(pageId))
    }
    if (method === 'Runtime.evaluate') {
      reads.push(urlOf(pageId))
      return `text of ${urlOf(pageId)}`
    }
    return {}
  }
  const protocol = {
    emit,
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
      on: () => () => {},
    },
    onSessionEvent: (on: string, handler: Handler['handler']) => {
      const entry = { on, handler }
      handlers.add(entry)
      return () => handlers.delete(entry)
    },
    session: () => ({
      Page: {
        enable: async () => {},
        getFrameTree: async () => ({
          frameTree: { frame: { loaderId: 'before' } },
        }),
      },
      Network: { enable: async () => {} },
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
      getSession: async (
        pageId: number,
        options?: { allowUnresponsive?: boolean },
      ) => {
        if (!options?.allowUnresponsive) asleep.delete(pageId)
        return {
          targetId: `target-${pageId}`,
          sessionId: `session-${pageId}`,
          session: pageApi(pageId),
          url: urlOf(pageId),
        }
      },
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
        show(pageId, urlOf(pageId))
      },
    }),
    observe: (pageId: number) => ({
      snapshot: async () => {
        reads.push(urlOf(pageId))
        return { text: `text of ${urlOf(pageId)}`, refs: new Map() }
      },
      // The page's own session stands in for frames it has not attached to.
      frameSession: async () => pageApi(pageId),
      ownFrameSession: () => pageApi(pageId),
    }),
    input: (pageId: number) => ({
      click: async () => clicks.push(urlOf(pageId)),
      scroll: async () => {},
    }),
    runFirstInCrossOriginFrames: async (pageId: number) => {
      clicks.push(urlOf(pageId))
    },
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
    frames,
    separateFrames,
    parts,
    painted,
    /** A page that was there before the call does not wait for anyone. */
    showLate: (pageId: number, file: string) => showPart(pageId, file, false),
    showInVain: (pageId: number, file: string) => {
      showPart(pageId, file, true)
      paused.get(`request-${paused.size - 1}`)?.(false)
    },
    arrived: (pageId: number) => [...(arrived.get(pageId) ?? [])],
    busy,
    asleep,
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
    /** How many listen for files the browser holds. */
    watchers: () =>
      [...handlers].filter(({ on }) => on === 'Fetch.requestPaused').length,
    /** What a link, script or redirect in the page does. */
    follow(pageId: number, url: string, frameId = `target-${pageId}`) {
      if (!holding || !url.startsWith('file:')) return load(pageId, url)
      const requestId = `request-${paused.size}`
      paused.set(requestId, (go) => {
        if (go) load(pageId, url)
      })
      emit('Fetch.requestPaused', { requestId, request: { url }, frameId })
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
  const embedded: (string | undefined)[] = []
  const shown: string[][] = []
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
    admitShown: async (urls) => {
      const open = urls.filter((url) => !shown.flat().includes(url))
      if (open.length > 0) shown.push([...open])
      const refused = urls.filter((url) => !yes.includes(url))
      return refused.length > 0
        ? { refused, why: `no to ${refused.join(', ')}.` }
        : { refused }
    },
    // Files for a page have tests of their own: page-gate-files.test.ts.
    admitFiles: async (files) => ({ files: [...files] }),
    admitCode: async () => {
      if (!code) throw new PageGateRefusal('no to scripts')
      return undefined
    },
  }
  return { gate, asked, embedded, shown }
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
      // A file opens in an empty page, so that what it shows can be held.
      expect(
        allowed.loads.filter((url) => url !== 'about:blank'),
        label,
      ).toEqual([FILE_A])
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

  it('leaves a page alone that has moved on while the user thought', async () => {
    const good = 'https://good.test/'
    for (const [goesTo, endsOn] of [
      [good, good],
      // Nobody was asked about this one, so it is not left open either.
      [FILE_B, WEB],
      [undefined, WEB],
    ] as const) {
      const browser = fakeBrowser()
      const { gate } = fakeGate()
      const click = defineTool({
        name: 'act',
        description: '',
        input: z.object({ page: z.number() }),
        handler: async (args) => {
          browser.follow(args.page, FILE_A)
          return textResult('clicked')
        },
      })
      const result = await executeTool(
        click,
        { page: 1 },
        {
          session: browser.session,
          pageGate: {
            ...gate,
            admit: async (url, options) => {
              if (goesTo) browser.follow(1, goesTo)
              return await gate.admit(url, options)
            },
          },
        },
      )
      expect(textOf(result)).toContain(`no to ${FILE_A}`)
      expect(browser.urlOf(1)).toBe(endsOn)
    }
  })

  it('opens no file and leaves nothing behind when it cannot be watched', async () => {
    for (const fails of ['attachToTarget', 'Fetch.enable']) {
      const { session, loads, detachedWatches, watchers, arrived } =
        fakeBrowser(FILE_A)
      const { gate, asked } = fakeGate([FILE_A, FILE_B])
      const protocol = session.protocol as unknown as {
        Target: Record<string, unknown>
        session(id: string): { Fetch: Record<string, unknown> }
        emit(event: string, params: unknown): void
      }
      const failed: string[] = []
      const { Fetch, ...domains } = protocol.session('watch')
      if (fails === 'attachToTarget') {
        protocol.Target.attachToTarget = async () => {
          throw new Error('no answer')
        }
      }
      protocol.session = () => ({
        ...domains,
        Fetch: {
          ...Fetch,
          // The browser did hold a file, but its answer never came.
          enable: async () => {
            protocol.emit('Fetch.requestPaused', {
              requestId: 'held',
              request: { url: PHOTO },
              resourceType: 'Image',
            })
            throw new Error('no answer')
          },
          failRequest: async ({ requestId }: { requestId: string }) => {
            expect(detachedWatches()).toBe(0)
            failed.push(requestId)
            // The page asks for another one meanwhile.
            if (requestId !== 'held') return
            protocol.emit('Fetch.requestPaused', {
              requestId: 'held later',
              request: { url: PHOTO },
              resourceType: 'Image',
            })
          },
        },
      })

      const before = watchers()
      const result = await executeTool(
        navigate,
        { page: 1, action: 'url', url: FILE_B },
        { session, pageGate: gate },
      )
      expect(result.isError).toBe(true)
      expect(loads).toEqual([])
      expect(arrived(1)).toEqual([])
      expect(asked).not.toContain(PHOTO)
      const attached = fails === 'Fetch.enable'
      expect(watchers()).toBe(before)
      expect(detachedWatches()).toBe(attached ? 1 : 0)
      expect(failed).toEqual(attached ? ['held', 'held later'] : [])
    }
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

  it('holds what a local page shows until one question is answered', async () => {
    for (const [def, args] of [
      [tabs, { action: 'new', url: FILE_A }],
      [navigate, { page: 1, action: 'url', url: FILE_A }],
    ] as const) {
      for (const yes of [[PHOTO], [PHOTO, KEY]]) {
        const browser = fakeBrowser()
        browser.parts.set(FILE_A, [PHOTO, KEY])
        const { gate, shown } = fakeGate([FILE_A, ...yes])
        const result = await executeTool(def, args, {
          session: browser.session,
          pageGate: gate,
        })
        const label = `${def.name} ${yes.length}`
        // A no leaves the file out; the page is there all the same.
        expect(result.isError, label).toBeFalsy()
        expect(shown, label).toEqual([[PHOTO, KEY]])
        const page = def === tabs ? 2 : 1
        expect(browser.arrived(page), label).toEqual(yes)
        expect(
          textOf(result).includes('without some of its files'),
          label,
        ).toBe(yes.length === 1)

        const read = await executeTool(
          readPage,
          { page },
          { session: browser.session, pageGate: gate },
        )
        expect(textOf(read), label).toContain(`text of ${FILE_A}`)
        expect(shown, label).toHaveLength(1)
      }
    }
  })

  it('asks about what a page showed before the call, then reads it', async () => {
    const browser = fakeBrowser()
    browser.parts.set(FILE_A, [PHOTO, KEY])
    browser.open(FILE_A)
    const no = fakeGate([FILE_A, PHOTO])
    const refused = await executeTool(
      readPage,
      { page: 2 },
      { session: browser.session, pageGate: no.gate },
    )
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain(`no to ${KEY}`)
    expect(no.shown).toEqual([[PHOTO, KEY]])
    expect(browser.reads).toEqual([])

    const yes = fakeGate([FILE_A, PHOTO, KEY])
    const read = await executeTool(
      readPage,
      { page: 2 },
      { session: browser.session, pageGate: yes.gate },
    )
    expect(textOf(read)).toContain(`text of ${FILE_A}`)
    expect(yes.shown).toEqual([[PHOTO, KEY]])
  })

  it('withholds what was read when the page shows a file meanwhile', async () => {
    const browser = fakeBrowser(FILE_A)
    const { gate } = fakeGate([FILE_A])
    const lateRead = defineTool({
      name: 'read',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args, ctx) => {
        const { text } = await ctx.session.observe(args.page).snapshot()
        browser.showLate(args.page, KEY)
        return textResult(text)
      },
    })
    const result = await executeTool(
      lateRead,
      { page: 1 },
      { session: browser.session, pageGate: gate },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(`no to ${KEY}`)
    expect(textOf(result)).not.toContain('text of')
  })

  it('remembers a file that a page has painted and dropped', async () => {
    const browser = fakeBrowser()
    const { gate } = fakeGate([FILE_A])
    const call = { session: browser.session, pageGate: gate }
    const args = { page: 1, action: 'url', url: FILE_A }
    await executeTool(navigate, args, call)
    // Between two calls nothing is held.
    browser.showLate(1, KEY)
    browser.painted.add(1)
    browser.reads.length = 0
    // Asking for it again, now in vain, does not take it off the canvas.
    browser.showInVain(1, KEY)
    const result = await executeTool(readPage, { page: 1 }, call)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(`no to ${KEY}`)
    expect(browser.reads).toEqual([])
  })

  it('does not read a painted page that another local page opened', async () => {
    const browser = fakeBrowser(FILE_A)
    browser.open(FILE_B)
    browser.painted.add(2)
    const popup = { targetId: 'target-2', openerPageId: 1, url: FILE_B }
    const session = Object.assign(browser.session, {
      pageUi: {
        supported: true,
        popupsSince: () => [],
        recentPopups: () => [popup],
        pendingDialog: () => undefined,
        onPageEvent: () => () => {},
      },
    })
    const call = { session, pageGate: fakeGate([FILE_A, FILE_B]).gate }
    const refused = await executeTool(readPage, { page: 2 }, call)
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('with navigate')
    expect(browser.reads).toEqual([])

    // Opened again it is heard from the start.
    await executeTool(navigate, { page: 2, action: 'url', url: FILE_B }, call)
    const read = await executeTool(readPage, { page: 2 }, call)
    expect(textOf(read)).toContain(`text of ${FILE_B}`)
  })

  it('marks what a call saves with the local files it read', async () => {
    const save = defineTool({
      name: 'read',
      description: '',
      input: z.object({ page: z.number() }),
      handler: async (args, ctx) => {
        recordBrowserOutputFile('/out/early.png')
        await ctx.session.observe(args.page).snapshot()
        recordBrowserOutputFile('/out/shot.png')
        return textResult('saved')
      },
    })
    const madeFrom = async (first: string, pageGate?: PageGate) => {
      const browser = fakeBrowser()
      browser.parts.set(FILE_A, [PHOTO])
      browser.open(first)
      const files = createBrowserOutputFileAccess()
      await withBrowserOutputFileAccess(files, () =>
        executeTool(save, { page: 2 }, { session: browser.session, pageGate }),
      )
      return ['early', 'shot'].map((name) =>
        (files.madeFrom.get(`/out/${name}.png`) ?? []).flatMap((s) => [...s]),
      )
    }
    const { gate } = fakeGate([FILE_A, PHOTO])
    expect(await madeFrom(FILE_A, gate)).toEqual([
      [FILE_A, PHOTO],
      [FILE_A, PHOTO],
    ])
    expect(await madeFrom(WEB, gate)).toEqual([[], []])
    // In Full access nobody looks, so nobody knows.
    expect(await madeFrom(WEB)).toEqual([['unchecked:'], ['unchecked:']])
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

  it('wakes a sleeping page before it looks at its frames', async () => {
    const browser = fakeBrowser(FILE_A)
    browser.frames.set(FILE_A, [FILE_B])
    browser.asleep.add(1)
    const { gate, asked } = fakeGate([FILE_A, FILE_B])
    const result = await executeTool(
      readPage,
      { page: 1 },
      { session: browser.session, pageGate: gate },
    )
    expect(result.isError).toBeUndefined()
    expect(asked).toEqual([FILE_A, FILE_B])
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
    const code = 'await browser.input(1).click("e1")'
    const refused = await executeTool(
      run,
      { code },
      {
        session: browser.session,
        pageGate: fakeGate([], { code: false }).gate,
      },
    )
    expect(textOf(refused)).toContain('no to scripts')
    expect(browser.clicks).toEqual([])

    const free = await executeTool(run, { code }, { session: browser.session })
    expect(free.isError).toBeUndefined()
    expect(browser.clicks).toEqual([WEB])
  })

  it("gives tools the connection of a frame's own process at once", async () => {
    const readFrame = defineTool({
      name: 'read',
      description: '',
      input: z.object({ page: z.number() }),
      annotations: { readOnlyHint: true },
      handler: async (args, ctx) => {
        const frame = ctx.session.observe(args.page).ownFrameSession('frame')
        const answer = await frame?.Runtime.evaluate({ expression: '1' })
        return textResult(String(answer?.result.value))
      },
    })
    const { session } = fakeBrowser()
    const result = await executeTool(
      readFrame,
      { page: 1 },
      { session, pageGate: fakeGate().gate },
    )
    expect(textOf(result)).toContain(`text of ${WEB}`)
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

  it('holds what a file shows that a raw command opened', async () => {
    const doc = 'file:///docs/a.html'
    const picture = 'file:///private/b.png'
    const page = 'https://site.test/'
    const commands: Record<string, (session: BrowserSession) => unknown> = {
      'cdp with a session': (session) =>
        session.cdp('Page.navigate', { url: doc }, 'session-1'),
      'cdp to an earlier page': (session) =>
        session.cdp('Page.navigateToHistoryEntry', { entryId: 0 }, 'session-1'),
      // The browser goes by the entry and ignores the address.
      'cdp to an earlier page, naming another': (session) =>
        session.cdp(
          'Page.navigateToHistoryEntry',
          { entryId: 0, url: page },
          'session-1',
        ),
      'the connection of a page': async (session) =>
        (await session.pages.getSession(1)).session.Page.navigate({ url: doc }),
      'an earlier page on the connection': async (session) =>
        (await session.pages.getSession(1)).session.Page.navigateToHistoryEntry(
          { entryId: 0 },
        ),
      'the back button': (session) => session.nav(1).back(),
    }
    for (const [name, command] of Object.entries(commands)) {
      const { session, parts, arrived, follow } = fakeBrowser(doc)
      follow(1, page)
      parts.set(doc, [picture])
      const { gate, shown } = fakeGate([doc])
      const script = defineTool({
        name: 'run',
        description: '',
        input: z.object({}),
        handler: async (_, ctx) => {
          await command(ctx.session)
          return textResult('done')
        },
      })
      await executeTool(script, {}, { session, pageGate: gate })
      expect({ name, shown, arrived: arrived(1) }).toEqual({
        name,
        shown: [[picture]],
        arrived: [],
      })
    }
  })

  it('says so when the browser shows a new tab page instead', async () => {
    const browser = fakeBrowser()
    const address = 'https://shop.test/docs/a.html'
    browser.landsOn.set(address, NEW_TAB)
    const { gate, asked } = fakeGate()
    const ctx = { session: browser.session, pageGate: gate }
    const failed = await executeTool(tabs, { action: 'new', url: address }, ctx)
    expect(textOf(failed)).toContain('could not open that address')

    for (const url of [NEW_TAB, 'about:newtab']) {
      browser.landsOn.set(url, NEW_TAB)
      const wanted = await executeTool(tabs, { action: 'new', url }, ctx)
      expect(wanted.isError, url).toBeUndefined()
      expect(textOf(wanted), url).not.toContain('could not open')
    }
    expect(asked).toEqual([])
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
      [
        run,
        {
          code: `const session = await browser.observe(1).ownFrameSession('frame'); await session.Runtime.evaluate({ expression: '1' })`,
        },
      ],
      [run, { code: `await browser.runFirstInCrossOriginFrames(1, '1')` }],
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

  it('checks a call handed back on a busy page again when it is repeated', async () => {
    const saved = { ...pageHoldGuard }
    Object.assign(pageHoldGuard, { busyProbeAfterMs: 10, busyGraceMs: 60 })
    try {
      for (const movesOn of [false, true]) {
        const browser = fakeBrowser()
        Object.assign(browser.session, {
          pageUi: {
            supported: true,
            pendingDialog: () => undefined,
            pendingNavigation: () => undefined,
            onDialog: () => () => {},
            onPageChange: () => () => {},
          },
        })
        Object.assign(browser.session.pages, {
          getAttachedSession: () => ({
            Runtime: { evaluate: () => new Promise(() => {}) },
          }),
        })
        let runs = 0
        let finish = () => {}
        const click = defineTool({
          name: 'click',
          description: '',
          input: z.object({ page: z.number() }),
          handler: async () => {
            runs += 1
            await new Promise<void>((resolve) => {
              finish = resolve
            })
            return textResult('what the click showed')
          },
        })
        const { gate, asked } = fakeGate()
        const call = () =>
          executeTool(
            click,
            { page: 1 },
            { session: browser.session, pageGate: gate },
          )

        expect((await call()).structuredContent).toMatchObject({
          unresponsive: true,
        })
        if (movesOn) browser.follow(1, FILE_A)
        finish()
        const repeat = textOf(await call())

        expect(runs).toBe(1)
        expect(asked).toEqual(movesOn ? [FILE_A] : [])
        if (movesOn) {
          expect(repeat).toContain(`no to ${FILE_A}`)
          expect(repeat).not.toContain('what the click showed')
        } else {
          expect(repeat).toContain('what the click showed')
          expect(repeat).toContain('did not run it again')
        }
      }
    } finally {
      Object.assign(pageHoldGuard, saved)
    }
  })
})
