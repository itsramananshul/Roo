import type { BrowserSession } from '@roo/browser-core/core/session'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { ToolContext, ToolDefinition } from './framework'
import { pageUiOf } from './page-ui-notes'

/**
 * Asking the user before a call opens or reads Roo's own pages or a local
 * file. The server decides which addresses need a yes and asks (PageGate,
 * apps/server/src/lib/page-access); this module makes sure no browser tool
 * gets past it:
 *
 *   1. begin():  the address and the page a call names are checked before the
 *      tool runs;
 *   2. session:  the BrowserSession the tool gets checks every address it
 *      opens and every page it reads, so `run` scripts, playbooks and
 *      multi-page tools are covered too;
 *   3. watch:    while a call works on a local file, a link, script or
 *      redirect that leads to another file is held until the user answers;
 *   4. settle(): a page (or popup) that still ended up on such an address is
 *      put back, and the call's output withheld, unless the user says yes.
 *
 * Callers without a gate (Full access, external MCP clients, in-process
 * helpers) skip all of it.
 */
export interface PageGate {
  /** Whether opening or reading `url` can need the user's yes. */
  guards(url: string): boolean
  /**
   * Resolves once `url` may be opened, asking the user if needed; the result
   * is the note they added to their yes. Throws PageGateRefusal otherwise.
   */
  admit(
    url: string,
    options?: PageGateAdmitOptions,
  ): Promise<string | undefined>
}

export interface PageGateAdmitOptions {
  signal?: AbortSignal
  /** Stop waiting for the answer after this long (the question stays open). */
  budgetMs?: number
  /** The page that shows `url` in a frame. */
  embeddedIn?: string
}

/** The user said no, or has not answered. The message is for the model. */
export class PageGateRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PageGateRefusal'
  }
}

/** Tools that manage tabs and windows without looking inside a page. */
const NEVER_READS: ReadonlySet<string> = new Set([
  'tabs',
  'tab_groups',
  'windows',
  'downloads',
  'ask_user',
  'ask_user_wait',
])

/** Tools whose `url` is data or a file with its own read rules. */
const URL_IS_NOT_OPENED: ReadonlySet<string> = new Set(['drop', 'audio'])

/** Raw commands that leave, close or only describe a target. */
const HOUSEKEEPING: ReadonlySet<string> = new Set([
  'Page.close',
  'Page.getNavigationHistory',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Target.activateTarget',
  'Target.closeTarget',
  'Target.detachFromTarget',
  'Target.getTargetInfo',
])

/** A click can return shortly before the navigation it caused starts. */
const LATE_NAVIGATION_MS = 300

interface FrameTree {
  frame: { url: string }
  childFrames?: FrameTree[]
}

interface PausedRequest {
  requestId: string
  request: { url: string }
}

interface WatchConnection extends ProtocolApi {
  session(sessionId: string): ProtocolApi
  onSessionEvent(
    event: string,
    handler: (params: unknown, sessionId: string) => void,
  ): () => void
}

type Params = Record<string, unknown>
type AnyFunction = (...args: unknown[]) => unknown

export class GatedCall {
  /** The session the tool must use; see the module comment. */
  readonly session: BrowserSession
  /** What the user wrote next to a yes, for the call's result. */
  readonly notes: string[] = []
  private readonly startedAt = Date.now()
  private readonly readsPages: boolean
  private readonly popupCursor: number | undefined
  /**
   * Pages this call read, opened or navigated, with the address each had
   * before; settle() looks at where they are now.
   */
  private readonly touched = new Map<number, string | undefined>()
  private readonly watched = new Map<number, Promise<() => Promise<void>>>()
  private readonly decisions = new Set<Promise<void>>()
  private refusal: string | undefined

  constructor(
    private readonly gate: PageGate,
    private readonly def: Pick<ToolDefinition, 'name' | 'annotations'>,
    private readonly args: Params,
    private readonly ctx: Pick<
      ToolContext,
      'session' | 'signal' | 'callBudgetMs' | 'caller'
    >,
  ) {
    this.readsPages = !NEVER_READS.has(def.name)
    this.popupCursor = pageUiOf(ctx.session)?.popupCursor?.()
    this.session = this.gatedSession()
  }

  /** Asks about the address and page the call names, before it does anything. */
  async begin(): Promise<void> {
    const { url, page } = this.args
    if (typeof url === 'string' && !URL_IS_NOT_OPENED.has(this.def.name)) {
      await this.admit(url)
    }
    if (typeof page !== 'number') return
    if (this.def.name === 'navigate') {
      // Leaving a page is not reading it; nav() checks where it leads.
      await this.touch(page)
    } else if (this.readsPages) {
      await this.admitPage(page)
    }
  }

  /**
   * Waits for navigations still held for an answer, then checks where the
   * call left its pages. Returns why the result must be withheld, if so.
   */
  async settle(): Promise<string | undefined> {
    if (this.watched.size > 0 && !this.def.annotations?.readOnlyHint) {
      await Bun.sleep(LATE_NAVIGATION_MS)
    }
    while (this.decisions.size > 0) await Promise.all(this.decisions)
    for (const [pageId, before] of this.touched) {
      const url = await this.currentUrl(pageId)
      if (url === undefined || !this.gate.guards(url)) continue
      await this.keepOr(url, async () => {
        // A tab that already showed it stays; it was only not read.
        if (url !== before) await this.leave(pageId)
      })
    }
    for (const popup of this.newPopups()) {
      await this.keepOr(popup.url, async () => {
        if (!popup.targetId) return
        await this.ctx.session.protocol.Target.closeTarget({
          targetId: popup.targetId,
        })
      })
    }
    return this.refusal
  }

  async dispose(): Promise<void> {
    const watches = [...this.watched.values()]
    this.watched.clear()
    await Promise.all(
      watches.map((watch) => watch.then((stop) => stop()).catch(() => {})),
    )
  }

  private async admit(url: string, embeddedIn?: string): Promise<void> {
    if (!this.gate.guards(url)) return
    const { signal, callBudgetMs } = this.ctx
    const note = await this.gate.admit(url, {
      signal,
      ...(callBudgetMs !== undefined && {
        budgetMs: Math.max(0, callBudgetMs - (Date.now() - this.startedAt)),
      }),
      ...(embeddedIn !== undefined && { embeddedIn }),
    })
    if (note) this.notes.push(note)
  }

  /** Allows work on `pageId` as it is now: its address, and its file frames. */
  private async admitPage(pageId: number): Promise<void> {
    const url = await this.touch(pageId)
    if (url === undefined || !this.gate.guards(url)) return
    await this.admit(url)
    await this.watch(pageId)
    // A local file may show other local files in frames.
    const { session } = await this.ctx.session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    const tree = await session.Page.getFrameTree().catch(() => undefined)
    for (const frame of childFrameUrls(tree?.frameTree as FrameTree)) {
      await this.admit(frame, url)
    }
  }

  /** Notes that this call works on `pageId`; returns its address now. */
  private async touch(pageId: number): Promise<string | undefined> {
    const url = await this.currentUrl(pageId)
    if (!this.touched.has(pageId)) this.touched.set(pageId, url)
    return url
  }

  private async currentUrl(pageId: number): Promise<string | undefined> {
    const { pages } = this.ctx.session
    const info = (await pages.refresh?.(pageId)) ?? pages.getInfo(pageId)
    return info?.url
  }

  /** Admits `url`, or undoes what opened it and records why. */
  private async keepOr(
    url: string,
    undo: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await this.admit(url)
    } catch (error) {
      await undo().catch(() => {})
      if (!(error instanceof PageGateRefusal)) throw error
      this.refusal ??= error.message
    }
  }

  /**
   * Back to the last page that needs no yes, or to an empty one. A tab that
   * is not the caller's was moved by the user, so it stays where it is.
   */
  private async leave(pageId: number): Promise<void> {
    const { caller } = this.ctx
    const tabId = this.ctx.session.pages.getInfo(pageId)?.tabId
    if (caller && tabId !== undefined) {
      const owner = tabOwnershipOf(this.ctx.session).view(tabId, caller)
      if (owner.kind !== 'you') return
    }
    const { session } = await this.ctx.session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    const earlier = entries
      .slice(0, currentIndex)
      .reverse()
      .find((entry) => !this.gate.guards(entry.url))
    if (earlier) {
      await session.Page.navigateToHistoryEntry({ entryId: earlier.id })
    } else {
      await session.Page.navigate({ url: 'about:blank' })
    }
  }

  private newPopups() {
    const tracker = pageUiOf(this.ctx.session)
    if (!tracker || this.popupCursor === undefined) return []
    return tracker
      .popupsSince(this.popupCursor)
      .filter(
        (popup) =>
          popup.openerPageId !== undefined &&
          this.touched.has(popup.openerPageId) &&
          this.gate.guards(popup.url),
      )
  }

  /**
   * Holds navigations to local files in `pageId` until the user answers, for
   * as long as this call runs. Only pages that are themselves local files or
   * Roo's own can start one; the browser refuses them to websites.
   */
  private watch(pageId: number): Promise<() => Promise<void>> {
    let watch = this.watched.get(pageId)
    if (!watch) {
      watch = this.startWatch(pageId)
      watch.catch(() => {})
      this.watched.set(pageId, watch)
    }
    return watch
  }

  private async startWatch(pageId: number): Promise<() => Promise<void>> {
    const browser = this.ctx.session
    const connection = browser.protocol as WatchConnection | undefined
    const targetId = browser.pages.getInfo(pageId)?.targetId
    if (!connection?.onSessionEvent || !targetId) return async () => {}
    // Popups are only reported with their target once discovery is on.
    await pageUiOf(browser)?.ensureTargetDiscovery?.()
    const { sessionId } = await connection.Target.attachToTarget({
      targetId,
      flatten: true,
    })
    const session = connection.session(sessionId)
    const unsubscribe = connection.onSessionEvent(
      'Fetch.requestPaused',
      (params, from) => {
        if (from !== sessionId) return
        const decision = this.decide(session, params as PausedRequest)
        this.decisions.add(decision)
        void decision.finally(() => this.decisions.delete(decision))
      },
    )
    await session.Fetch.enable({
      patterns: [{ urlPattern: 'file://*', resourceType: 'Document' }],
    })
    return async () => {
      unsubscribe()
      await connection.Target.detachFromTarget({ sessionId })
    }
  }

  private async decide(
    session: ProtocolApi,
    { requestId, request }: PausedRequest,
  ): Promise<void> {
    try {
      await this.admit(request.url)
      await session.Fetch.continueRequest({ requestId })
    } catch (error) {
      if (error instanceof PageGateRefusal) this.refusal ??= error.message
      // Aborted keeps the page that is showing instead of an error page.
      await session.Fetch.failRequest({
        requestId,
        errorReason: 'Aborted',
      }).catch(() => {})
    }
  }

  private gatedSession(): BrowserSession {
    const base = this.ctx.session
    const script = this.def.name === 'run'
    const read = (pageId: number) =>
      this.readsPages ? this.admitPage(pageId) : Promise.resolve()
    const pages =
      typeof base.pages === 'object' && base.pages !== null
        ? this.gatedPages(base.pages, read, script)
        : base.pages
    const overrides: Record<string, unknown> = {
      pages,
      observe: (pageId: number) =>
        checkedMethods(base.observe(pageId), () => read(pageId)),
      input: (pageId: number) =>
        checkedMethods(base.input(pageId), () => read(pageId)),
      nav: (pageId: number) =>
        checkedMethods(base.nav(pageId), async (method, args) => {
          await this.touch(pageId)
          if (method === 'goto') await this.admit(String(args[0]))
          else if (method === 'reload') await read(pageId)
          else await this.admitHistoryStep(pageId, method === 'back' ? -1 : 1)
        }),
      screenshot: async (...args: Parameters<BrowserSession['screenshot']>) => {
        await read(args[0])
        return await base.screenshot(...args)
      },
      screenshotForTarget: async (
        ...args: Parameters<BrowserSession['screenshotForTarget']>
      ) => {
        await read(args[0])
        return await base.screenshotForTarget(...args)
      },
      cdp: async (method: string, params?: Params, sessionId?: string) => {
        await this.admitRaw(method, params, sessionId)
        return await base.cdp(method, params, sessionId)
      },
      cdpJson: async (method: string, json: string, sessionId?: string) => {
        await this.admitRaw(method, parseParams(json), sessionId)
        return await base.cdpJson(method, json, sessionId)
      },
      cdpJsonForPage: async (pageId: number, method: string, json: string) => {
        await this.touch(pageId)
        if (!HOUSEKEEPING.has(method)) await read(pageId)
        await this.admitRaw(method, parseParams(json))
        return await base.cdpJsonForPage(pageId, method, json)
      },
    }
    if (script) {
      // Only scripts get these wrapped: built-in tools key per-browser state
      // by the `protocol` object (tab-ownership.ts), and a wrapper would
      // split it.
      for (const property of ['protocol', 'connection'] as const) {
        const connection = (base as unknown as Record<string, unknown>)[
          property
        ]
        if (connection) {
          overrides[property] = this.gatedConnection(connection as object)
        }
      }
    }
    return overlay(base, overrides)
  }

  private gatedPages(
    base: BrowserSession['pages'],
    read: (pageId: number) => Promise<void>,
    script: boolean,
  ): BrowserSession['pages'] {
    return overlay(base, {
      newPage: async (...args: Parameters<typeof base.newPage>) => {
        await this.admit(args[0])
        const pageId = await base.newPage(...args)
        this.touched.set(pageId, undefined)
        return pageId
      },
      getSession: async (...args: Parameters<typeof base.getSession>) => {
        await read(args[0])
        const page = await base.getSession(...args)
        if (!script) return page
        return {
          ...page,
          session: this.gatedApi(page.session, page.sessionId),
        }
      },
      ...(script && {
        getAttachedSession: (pageId: number) => {
          const session = base.getAttachedSession(pageId)
          return session && this.gatedApi(session, undefined, pageId)
        },
      }),
    })
  }

  private async admitHistoryStep(pageId: number, step: 1 | -1): Promise<void> {
    const { session } = await this.ctx.session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    const entry = entries[currentIndex + step]
    if (entry) await this.admit(entry.url)
  }

  /** The checks for a raw protocol command, on the browser or one session. */
  private async admitRaw(
    method: string,
    params: Params = {},
    sessionId?: string,
  ): Promise<void> {
    if (typeof params.url === 'string') await this.admit(params.url)
    if (method === 'Page.navigateToHistoryEntry' && sessionId) {
      const history = (await this.ctx.session.cdp(
        'Page.getNavigationHistory',
        {},
        sessionId,
      )) as { entries: { id: number; url: string }[] }
      const entry = history.entries.find((e) => e.id === params.entryId)
      if (entry) await this.admit(entry.url)
    }
    if (HOUSEKEEPING.has(method)) return
    if (typeof params.targetId === 'string') {
      await this.admitTarget({ targetId: params.targetId })
    }
    // Target.sendMessageToTarget names its session in the parameters.
    const session = sessionId ?? params.sessionId
    if (typeof session === 'string') await this.admitTarget({}, session)
  }

  private async admitTarget(params: Params, sessionId?: string): Promise<void> {
    const { targetInfo } = (await this.ctx.session.cdp(
      'Target.getTargetInfo',
      params,
      sessionId,
    )) as { targetInfo?: { url?: string } }
    if (targetInfo?.url) await this.admit(targetInfo.url)
  }

  /** `run`'s view of the browser connection: every command is checked. */
  private gatedConnection(connection: object): object {
    const raw = connection as {
      session(sessionId: string): ProtocolApi
      rawSend: AnyFunction
      rawSendJson: AnyFunction
    }
    return this.gatedApi(connection as ProtocolApi, undefined, undefined, {
      session: (sessionId: string) =>
        this.gatedApi(raw.session(sessionId), sessionId),
      rawSend: async (method: string, params?: Params, sessionId?: string) => {
        await this.admitRaw(method, params, sessionId)
        return await raw.rawSend(method, params, sessionId)
      },
      rawSendJson: async (method: string, json: string, sessionId?: string) => {
        await this.admitRaw(method, parseParams(json), sessionId)
        return await raw.rawSendJson(method, json, sessionId)
      },
    })
  }

  private gatedApi(
    api: ProtocolApi,
    sessionId?: string,
    pageId?: number,
    overrides: Record<string, unknown> = {},
  ): ProtocolApi {
    return new Proxy(api, {
      get: (target, domain) => {
        if (typeof domain === 'string' && domain in overrides) {
          return overrides[domain]
        }
        const value = Reflect.get(target, domain, target)
        if (typeof value === 'function') return value.bind(target)
        if (!value || typeof value !== 'object') return value
        return checkedMethods(value, async (command, args) => {
          const method = `${String(domain)}.${command}`
          if (pageId !== undefined && !HOUSEKEEPING.has(method)) {
            await this.admitPage(pageId)
          }
          await this.admitRaw(method, args[0] as Params | undefined, sessionId)
        })
      },
    })
  }
}

/** `target` with some members replaced; the rest stay bound to it. */
function overlay<T extends object>(
  target: T,
  overrides: Record<string, unknown>,
): T {
  return new Proxy(target, {
    get(_, property) {
      if (typeof property === 'string' && property in overrides) {
        return overrides[property]
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** `target` with every method waiting for `check`; `on` only subscribes. */
function checkedMethods<T extends object>(
  target: T,
  check: (method: string, args: unknown[]) => Promise<void>,
): T {
  return new Proxy(target, {
    get(_, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (property === 'on') return value.bind(target)
      return async (...args: unknown[]) => {
        await check(String(property), args)
        return await Reflect.apply(value as AnyFunction, target, args)
      }
    },
  })
}

function childFrameUrls(tree: FrameTree | undefined): string[] {
  return (tree?.childFrames ?? []).flatMap((child) => [
    child.frame.url,
    ...childFrameUrls(child),
  ])
}

/** Bad JSON is left for the browser connection to report. */
function parseParams(json: string): Params {
  try {
    return (JSON.parse(json) as Params) ?? {}
  } catch {
    return {}
  }
}
