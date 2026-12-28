import type {
  CreateTabParams,
  TabInfo as ProtocolTabInfo,
  WindowInfo,
} from '@roo/cdp-protocol/domains/browser'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { logger } from '../logger'
import { actingForNobody } from './actor'
import {
  type CdpConnection,
  EXCLUDED_URL_PREFIXES,
  type SessionId,
} from './connection'
import { waitForLoad } from './navigation'
import { BackgroundSizes, isCrashed, loadSleepingPage } from './sleeping-tabs'
import { isPrivateWindow } from './windows'

export interface PageInfo {
  pageId: number
  targetId: string
  tabId: number
  url: string
  title: string
  isActive: boolean
  isLoading: boolean
  loadProgress: number
  isPinned: boolean
  windowId?: number
  index?: number
  groupId?: string
  /** Internal browser pages (extensions, devtools) that are not offered as pages. */
  hidden?: true
  /** A tab in a private (incognito) window. */
  isPrivate?: true
}

export interface PageSession {
  targetId: string
  sessionId: string
  session: ProtocolApi
  url: string
}

export interface PageManagerHooks {
  /**
   * Runs right after Target.attachToTarget, before any domain is enabled, so
   * session-tagged events caused by enabling (a JavaScript dialog) can already
   * be attributed to the page.
   */
  onSessionCreated?: (
    session: ProtocolApi,
    pageId: number,
    sessionId: string,
  ) => void
  onSessionAttached?: (
    session: ProtocolApi,
    pageId: number,
    sessionId: string,
  ) => Promise<void>
  onPageDetached?: (pageId: number) => void
  /** A page was opened with `url`, which its server may have redirected. */
  onPageOpened?: (pageId: number, url: string) => void
  /**
   * Calls `listener` when a JavaScript dialog is (or becomes) open on the
   * page; returns an unsubscribe. Lets attach return instead of waiting on
   * domain enables that a dialog blocks.
   */
  watchDialog?: (pageId: number, listener: () => void) => () => void
  /** Whether the page's "Leave site?" (beforeunload) dialog is open. */
  isAskingToLeave?: (pageId: number) => boolean
}

/**
 * How long attach waits for a newly attached page to answer its first
 * renderer-side commands before telling the caller the page is unresponsive.
 * A responsiveness probe, not a work limit: the enables keep running and the
 * next getSession picks them up. Without it, a page frozen by a dialog that
 * opened before we attached hangs every tool until the 60 s CDP request
 * timeout, because Chromium never reports such a dialog to a new session.
 */
const ATTACH_RESPONSE_PROBE_MS = 3_000

/** How long a caller waits for a sleeping tab to finish loading its page. */
const WAKE_LOAD_WAIT_MS = 5_000

/** Cap on the browser-side tab lookup that explains an unresponsive page. */
const TAB_INFO_PROBE_MS = 2_000

/**
 * The page's renderer does not answer: almost always a JavaScript dialog that
 * opened before the agent attached. Chromium neither reports nor lets a new
 * debugger session answer such a dialog (Page.enable stays pending and
 * Page.handleJavaScriptDialog says "No dialog is showing"), but browser-side
 * navigation (Page.reload / Page.navigate) still works and discards it.
 */
export class PageUnresponsiveError extends Error {
  constructor(
    readonly pageId: number,
    readonly url: string,
    /** The tab is still loading: a navigation waits on its server. */
    readonly loading = false,
  ) {
    super(
      loading
        ? `Page ${pageId} (${url || 'unknown url'}) is still loading and does not answer yet: the browser is waiting for that server (a navigation started before the agent attached), and it holds every read of the page until the server answers. Check back in a while (snapshot), or navigate elsewhere or reload (navigate action="reload", page=${pageId}) if the site is down.`
        : `Page ${pageId} (${url || 'unknown url'}) is not responding: its main thread is blocked, most likely by a JavaScript alert/confirm/prompt that was already open before the agent attached, or by a script that keeps it busy. The browser does not let a new debugger session read or answer that dialog. Ask the user to answer it in the tab, or discard it by reloading (navigate action="reload", page=${pageId}; unsaved page state is lost). If the page is only busy, retry.`,
    )
    this.name = 'PageUnresponsiveError'
  }

  /** What the model is told; Full access discards the dialog itself. */
  messageFor(fullAccess?: boolean): string {
    if (!fullAccess || this.loading) return this.message
    return `Page ${this.pageId} (${this.url || 'unknown url'}) is not responding: its main thread is blocked, most likely by a JavaScript alert/confirm/prompt that was already open before the agent attached, or by a script that keeps it busy. The browser does not let a new debugger session read or answer that dialog. Discard it yourself by reloading (navigate action="reload", page=${this.pageId}; unsaved page state is lost). If the page is only busy, retry.`
  }
}

/** How long close waits for the tab to go away or to ask "Leave site?". */
const CLOSE_WAIT_MS = 3_000

/**
 * Browser.closeTab only starts the close: the page may still ask "Leave
 * site?" about unsaved work, and the tab stays until that is answered.
 */
export class PageStillOpenError extends Error {
  constructor(
    readonly pageId: number,
    readonly askingToLeave: boolean,
  ) {
    super(
      askingToLeave
        ? `Page ${pageId} is still open: it asks "Leave site?" because it may hold unsaved work.`
        : `Page ${pageId} has not closed yet. Check tabs action="list" in a moment.`,
    )
    this.name = 'PageStillOpenError'
  }
}

interface PendingAttach {
  pageId: number
  sessionId: SessionId
  /** Resolves once every domain is enabled and attach hooks have run. */
  ready: Promise<void>
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const OPENABLE_ADDRESS_SCHEMES = new Set([
  'http:',
  'https:',
  'about:',
  'file:',
  'chrome:',
  'chrome-extension:',
  'data:',
  'blob:',
  'view-source:',
])

function tabNotFound(tabId: number): Error {
  return new Error(
    `Tab ${tabId} not found after creation (it may have closed at once, for example after starting a download).`,
  )
}

/** Refuses what the browser would open as a new tab page instead of the address. */
function assertOpenableAddress(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(
      `cannot open ${JSON.stringify(url)}: it is not a full URL. Include the scheme, for example https://example.com.`,
    )
  }
  if (!OPENABLE_ADDRESS_SCHEMES.has(parsed.protocol)) {
    throw new Error(
      `cannot open ${JSON.stringify(url)}: use a full web address with http:// or https:// (or about: or file:).`,
    )
  }
}

/** Owns the stable pageId registry and its attached CDP tab sessions. */
export class PageManager {
  private readonly pages = new Map<number, PageInfo>()
  private readonly sessions = new Map<string, SessionId>()
  /** Attaches still waiting on their enables, keyed by targetId (deduped). */
  private readonly attaching = new Map<string, PendingAttach>()
  /**
   * Sessions attached to a crashed tab, keyed by targetId. Their enables
   * failed (a crashed renderer answers nothing), but the session itself
   * stays usable: Page.reload on it revives the tab, and the next attach
   * re-runs the enables on it instead of attaching yet another session.
   */
  private readonly crashedAttach = new Map<string, SessionId>()
  /** Sleeping tabs being loaded again, keyed by targetId (deduped). */
  private readonly waking = new Map<string, Promise<SessionId>>()
  private readonly backgroundSizes: BackgroundSizes
  /** Whose tabs each window seen so far holds; see `replacementWindow`. */
  private readonly windowOwners = new Map<number, string>()
  private connectionEpoch: number
  private nextPageId = 1

  constructor(
    private readonly cdp: CdpConnection,
    private readonly hooks: PageManagerHooks = {},
  ) {
    this.connectionEpoch = cdp.connectionEpoch()
    this.backgroundSizes = new BackgroundSizes(cdp)
  }

  /** Reconcile the registry with the browser's live tabs (upsert + drop vanished). */
  async list(options: { includeHidden?: boolean } = {}): Promise<PageInfo[]> {
    await this.ensureConnected()
    const result = await this.cdp.Browser.getTabs()
    const tabs = result.tabs as ProtocolTabInfo[]
    for (const tab of tabs) this.noteWindow(tab)

    const seen = new Set<string>()
    for (const tab of tabs) {
      seen.add(tab.targetId)
      const existing =
        this.findByTarget(tab.targetId) ?? this.findByTab(tab.tabId)
      if (existing) {
        if (existing.targetId !== tab.targetId) {
          this.sessions.delete(existing.targetId)
        }
        this.pages.set(
          existing.pageId,
          pageInfoFromProtocol(existing.pageId, tab, {
            windowId: existing.windowId,
          }),
        )
      } else {
        const pageId = this.nextPageId++
        this.pages.set(pageId, pageInfoFromProtocol(pageId, tab))
      }
    }

    for (const [pageId, info] of this.pages) {
      if (!seen.has(info.targetId)) {
        this.pages.delete(pageId)
        this.sessions.delete(info.targetId)
        this.attaching.delete(info.targetId)
        this.hooks.onPageDetached?.(pageId)
      }
    }

    return [...this.pages.values()]
      .filter((info) => options.includeHidden || !info.hidden)
      .sort((a, b) => a.pageId - b.pageId)
  }

  getInfo(pageId: number): PageInfo | undefined {
    return this.pages.get(pageId)
  }

  getTabId(pageId: number): number | undefined {
    return this.pages.get(pageId)?.tabId
  }

  /** The registered page whose CDP target is `targetId`, without listing. */
  getInfoByTarget(targetId: string): PageInfo | undefined {
    return this.findByTarget(targetId)
  }

  /** The registered page whose attached CDP session is `sessionId`. */
  getInfoBySession(sessionId: string): PageInfo | undefined {
    for (const [targetId, attached] of this.sessions) {
      if (attached === sessionId) return this.findByTarget(targetId)
    }
    return undefined
  }

  /**
   * Resolve a pageId to its attached CDP session, listing pages first if
   * unseen. Throws PageUnresponsiveError when the page cannot answer (see
   * there); `allowUnresponsive` returns the session as soon as it is
   * attached, without waiting on the renderer, for browser-side commands
   * (Page.navigate, Page.reload) that work while the renderer is blocked.
   *
   * A tab the browser put to sleep is loaded again first, in the background.
   * `wake: false` (and `allowUnresponsive`) leaves it asleep.
   */
  async getSession(
    pageId: number,
    opts: { allowUnresponsive?: boolean; wake?: boolean } = {},
  ): Promise<PageSession> {
    const reconnected = await this.ensureConnected()
    let info = this.pages.get(pageId)
    // A replaced tab has no target until the browser is asked for it.
    if (!info?.targetId || reconnected) {
      await this.list()
      info = this.pages.get(pageId)
    }
    if (!info) {
      throw new Error(`Unknown page ${pageId}. List pages to see what is open.`)
    }
    const sessionId = await this.attach(
      info.targetId,
      pageId,
      opts.allowUnresponsive ?? false,
      opts.wake ?? true,
    )
    return {
      targetId: info.targetId,
      sessionId,
      session: this.cdp.session(sessionId),
      url: info.url,
    }
  }

  getAttachedSession(pageId: number): ProtocolApi | null {
    const info = this.pages.get(pageId)
    if (!info) return null
    const sessionId = this.sessions.get(info.targetId)
    return sessionId ? this.cdp.session(sessionId) : null
  }

  async getActive(): Promise<PageInfo | null> {
    await this.ensureConnected()
    const result = await this.cdp.Browser.getActiveTab()
    if (!result.tab) return null

    await this.list()
    const tab = result.tab as ProtocolTabInfo
    const page = this.findByTarget(tab.targetId)
    return page && !page.hidden ? page : null
  }

  async refresh(pageId: number): Promise<PageInfo | undefined> {
    await this.ensureConnected()
    let info = this.pages.get(pageId)
    if (!info) {
      await this.list()
      info = this.pages.get(pageId)
    }
    if (!info) return undefined
    const observed = { ...info }

    try {
      const result = await this.cdp.Browser.getTabInfo({
        tabId: observed.tabId,
      })
      const tab = result.tab as ProtocolTabInfo
      const updated = pageInfoFromProtocol(pageId, tab, {
        windowId: observed.windowId,
      })
      const current = this.pages.get(pageId)
      if (!current) return undefined
      // Browser reconciliation can rebind a stable page ID while CDP is in
      // flight. A stale response must not overwrite the newer incarnation.
      if (!samePageInfo(current, observed)) return current
      if (updated.targetId !== observed.targetId) {
        this.sessions.delete(observed.targetId)
      }
      this.pages.set(pageId, updated)
      return updated
    } catch {
      await this.list()
      return this.pages.get(pageId)
    }
  }

  /**
   * The browser put a tab to sleep, or brought one back, and gave it a new tab
   * id: it is still the same page. A page listed under its new tab id already
   * keeps the page id it got there.
   */
  replaceTab(fromTabId: number, toTabId: number): void {
    const info = this.findByTab(fromTabId)
    if (!info || this.findByTab(toTabId)) return
    const sessionId = this.sessions.get(info.targetId)
    if (sessionId) this.backgroundSizes.forget(sessionId)
    this.sessions.delete(info.targetId)
    this.attaching.delete(info.targetId)
    this.crashedAttach.delete(info.targetId)
    this.hooks.onPageDetached?.(info.pageId)
    this.pages.set(info.pageId, { ...info, tabId: toTabId, targetId: '' })
  }

  /** Internal browser pages (Roo's own included) resolve to no page. */
  async resolveTabIds(tabIds: number[]): Promise<Map<number, number>> {
    const tabToPage = new Map<number, number>()
    for (const info of await this.list()) {
      if (tabIds.includes(info.tabId)) tabToPage.set(info.tabId, info.pageId)
    }
    return tabToPage
  }

  async newPage(
    url: string,
    opts?: {
      background?: boolean
      windowId?: number
      tabGroupId?: string
      /** Per-call creation handoff, before navigation/load waits. Never global. */
      onCreated?: (tabId: number) => void
    },
  ): Promise<number> {
    await this.ensureConnected()
    assertOpenableAddress(url)
    const created = await this.createTab({
      url,
      // Background unless a caller asks otherwise: agent work never changes
      // the user's view by itself (tabs action="show" does that on purpose).
      background: opts?.background ?? true,
      ...(opts?.windowId !== undefined && { windowId: opts.windowId }),
    })
    const createdTab = created.tab as ProtocolTabInfo
    this.noteWindow(createdTab)
    const tabId = createdTab.tabId
    opts?.onCreated?.(tabId)

    let tab: ProtocolTabInfo | undefined
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        tab = (await this.cdp.Browser.getTabInfo({ tabId })).tab as
          | ProtocolTabInfo
          | undefined
        if (!tab) break
        if (!tab.isLoading || tab.loadProgress >= 1) break
      } catch (error) {
        tab = undefined
        if (
          error instanceof Error &&
          /no tab|not found|closed|detached|unknown tab/i.test(error.message)
        ) {
          break
        }
      }
      await delay(100)
    }
    if (!tab) throw tabNotFound(tabId)
    // A download closes its tab as soon as it starts, right after it loaded.
    try {
      tab = (await this.cdp.Browser.getTabInfo({ tabId })).tab as
        | ProtocolTabInfo
        | undefined
    } catch {
      tab = undefined
    }
    if (!tab) throw tabNotFound(tabId)

    if (opts?.tabGroupId) {
      try {
        await this.cdp.Browser.addTabsToGroup({
          groupId: opts.tabGroupId,
          tabIds: [tabId],
        })
        tab = (await this.cdp.Browser.getTabInfo({ tabId }))
          .tab as ProtocolTabInfo
      } catch (error) {
        logger.warn('Failed to add new page to default tab group', {
          tabGroupId: opts.tabGroupId,
          tabId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // Another caller's list() may already have registered this tab while we
    // waited for it to load (many agents list and open tabs at once). Reuse
    // that page id instead of minting a second one for the same tab.
    const registered = this.findByTab(tabId) ?? this.findByTarget(tab.targetId)
    const pageId = registered?.pageId ?? this.nextPageId++
    this.pages.set(
      pageId,
      pageInfoFromProtocol(pageId, tab, {
        ...(createdTab.windowId !== undefined && {
          windowId: createdTab.windowId,
        }),
      }),
    )
    this.hooks.onPageOpened?.(pageId, url)
    return pageId
  }

  /**
   * A chat keeps the window it started in for its whole run. When the user
   * closes that window, its new tabs go to another one of the same kind.
   */
  private async createTab(params: CreateTabParams) {
    let request = params
    if (
      params.windowId === undefined &&
      typeof this.cdp.Browser.getWindows === 'function'
    ) {
      const windowId = await this.normalWindowId()
      if (windowId !== undefined) request = { ...params, windowId }
    }
    try {
      return await this.cdp.Browser.createTab(request)
    } catch (error) {
      if (
        request.windowId === undefined ||
        !(error instanceof Error) ||
        !error.message.includes('Browser window not found')
      ) {
        throw error
      }
      const windowId = await this.replacementWindow(request.windowId)
      return this.cdp.Browser.createTab({ ...request, windowId })
    }
  }

  /** A visible normal window of a regular profile, never a private one. */
  private async normalWindowId(): Promise<number | undefined> {
    if (typeof this.cdp.Browser.getWindows !== 'function') return undefined
    try {
      const { windows } = await this.cdp.Browser.getWindows()
      const regular = (windows as WindowInfo[]).filter(
        (window) => window.windowType === 'normal' && window.browserProfileId,
      )
      return (
        regular.find((window) => window.isVisible && window.isActive) ??
        regular.find((window) => window.isVisible)
      )?.windowId
    } catch {
      return undefined
    }
  }

  /**
   * The window used last among those with the closed window's profile, so a
   * private chat never lands in a normal window or the other way round.
   */
  private async replacementWindow(closedWindowId: number): Promise<number> {
    const owner = this.windowOwners.get(closedWindowId)
    const { windows } = await this.cdp.Browser.getWindows()
    const replacement = (windows as WindowInfo[]).find(
      (window) =>
        window.windowType === 'normal' &&
        owner !== undefined &&
        windowOwner(window) === owner,
    )
    if (!replacement) {
      throw new Error(
        'The window this chat was using is closed, and no other window of the same profile (or private session) is open.',
      )
    }
    return replacement.windowId
  }

  private noteWindow(tab: ProtocolTabInfo): void {
    if (tab.windowId !== undefined) {
      this.windowOwners.set(tab.windowId, windowOwner(tab))
    }
  }

  /** Throws PageStillOpenError, keeping the page, when the tab does not close. */
  async close(pageId: number): Promise<void> {
    if (!this.pages.has(pageId)) throw new Error(`Unknown page ${pageId}.`)
    // Only a session attached before the dialog opens hears of it and can
    // answer it. A page that cannot be attached is closed all the same.
    await this.getSession(pageId, { allowUnresponsive: true }).catch(() => {})
    const info = this.pages.get(pageId)
    if (!info) return
    await this.cdp.Browser.closeTab({ tabId: info.tabId })
    await this.waitUntilClosed(pageId, info.tabId)
    this.pages.delete(pageId)
    this.sessions.delete(info.targetId)
    this.attaching.delete(info.targetId)
    this.hooks.onPageDetached?.(pageId)
  }

  private async waitUntilClosed(pageId: number, tabId: number): Promise<void> {
    const deadline = Date.now() + CLOSE_WAIT_MS
    for (;;) {
      try {
        const { tab } = await this.cdp.Browser.getTabInfo({ tabId })
        if (!tab) return
      } catch {
        return
      }
      const asking = this.hooks.isAskingToLeave?.(pageId) ?? false
      if (asking || Date.now() >= deadline) {
        throw new PageStillOpenError(pageId, asking)
      }
      await delay(50)
    }
  }

  /**
   * Brings a page in front of the user: selects its tab and raises its window,
   * so the user sees what the agent opened.
   */
  async activate(pageId: number): Promise<PageInfo> {
    await this.ensureConnected()
    const info = (await this.refresh(pageId)) ?? this.requireInfo(pageId)
    await this.cdp.Browser.activateTab({ tabId: info.tabId })
    if (info.windowId !== undefined) {
      await this.cdp.Browser.activateWindow({ windowId: info.windowId })
    }
    return (await this.refresh(pageId)) ?? info
  }

  async move(
    pageId: number,
    opts?: { windowId?: number; index?: number },
  ): Promise<PageInfo> {
    await this.ensureConnected()
    const info = (await this.refresh(pageId)) ?? this.requireInfo(pageId)
    const result = await this.cdp.Browser.moveTab({
      tabId: info.tabId,
      ...(opts?.windowId !== undefined && { windowId: opts.windowId }),
      ...(opts?.index !== undefined && { index: opts.index }),
    })
    return this.updateFromTab(pageId, result.tab as ProtocolTabInfo)
  }

  detachSession(sessionId: SessionId): void {
    this.backgroundSizes.forget(sessionId)
    for (const [targetId, pending] of this.attaching) {
      if (pending.sessionId === sessionId) this.attaching.delete(targetId)
    }
    for (const [targetId, sid] of this.crashedAttach) {
      if (sid === sessionId) this.crashedAttach.delete(targetId)
    }
    for (const [targetId, sid] of this.sessions) {
      if (sid === sessionId) {
        this.sessions.delete(targetId)
        return
      }
    }
  }

  /**
   * Attaches once per target. Target.attachToTarget is answered by the
   * browser, but the domain enables need the renderer's main thread, which a
   * JavaScript dialog blocks. So the caller waits for whichever comes first:
   * enables done, a dialog reported for the page (returned as attached; tools
   * then see it through PageUiTracker), or the responsiveness probe (throws
   * PageUnresponsiveError). In the last two cases the enables keep running
   * and complete the attach once the page is free again.
   */
  private async attach(
    targetId: string,
    pageId: number,
    allowUnresponsive: boolean,
    wake: boolean,
  ): Promise<SessionId> {
    await this.ensureConnected()
    if (wake && !allowUnresponsive) {
      const waking = this.waking.get(targetId)
      if (waking) return waking
    }
    const cached = this.sessions.get(targetId)
    if (cached) return cached

    const pending =
      this.attaching.get(targetId) ?? (await this.startAttach(targetId, pageId))
    // Browser-side commands need only the attached session, not the enables.
    if (allowUnresponsive) return pending.sessionId
    try {
      return await this.answering(pending)
    } catch (error) {
      if (!wake || !isCrashed(error)) throw error
      let waking = this.waking.get(targetId)
      if (!waking) {
        waking = actingForNobody(() =>
          this.wake(targetId, pending, error),
        ).finally(() => this.waking.delete(targetId))
        this.waking.set(targetId, waking)
      }
      return waking
    }
  }

  /** Once per call: a tab that crashes again while loading stays an error. */
  private async wake(
    targetId: string,
    asleep: PendingAttach,
    crashed: unknown,
  ): Promise<SessionId> {
    const { pageId, sessionId } = asleep
    const session = this.cdp.session(sessionId)
    if (!(await loadSleepingPage(session))) throw crashed
    await this.answering(
      this.attaching.get(targetId) ??
        (await this.startAttach(targetId, pageId)),
    )
    const load = await waitForLoad(
      session,
      { returnAfterMs: WAKE_LOAD_WAIT_MS },
      this.hooks.watchDialog &&
        ((listener) =>
          this.hooks.watchDialog?.(pageId, listener) ?? (() => {})),
    )
    if (!load.dialog) await this.backgroundSizes.ensure(sessionId, targetId)
    return sessionId
  }

  /** The attached session, or PageUnresponsiveError. */
  private async answering(pending: PendingAttach): Promise<SessionId> {
    const { pageId } = pending
    const outcome = await this.awaitAttach(pending)
    if (outcome === 'unresponsive') {
      const tab = await this.tabLoadState(pageId)
      throw new PageUnresponsiveError(
        pageId,
        tab?.url ?? this.pages.get(pageId)?.url ?? '',
        tab?.isLoading ?? false,
      )
    }
    return pending.sessionId
  }

  /** The browser's view of a tab (browser-side, answered while the renderer is held). */
  private async tabLoadState(
    pageId: number,
  ): Promise<{ url: string; isLoading: boolean } | undefined> {
    const info = this.pages.get(pageId)
    if (!info) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        this.cdp.Browser.getTabInfo({ tabId: info.tabId }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), TAB_INFO_PROBE_MS)
        }),
      ])
      const tab = result?.tab as ProtocolTabInfo | undefined
      return tab ? { url: tab.url, isLoading: tab.isLoading } : undefined
    } catch {
      return undefined
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async startAttach(
    targetId: string,
    pageId: number,
  ): Promise<PendingAttach> {
    const epoch = this.connectionEpoch
    const revived = this.crashedAttach.get(targetId)
    const sessionId =
      revived ??
      (
        await this.cdp.Target.attachToTarget({
          targetId,
          flatten: true,
        })
      ).sessionId
    // A concurrent caller may have started the same attach meanwhile.
    const raced = this.attaching.get(targetId)
    if (raced) return raced
    this.crashedAttach.delete(targetId)
    const session = this.cdp.session(sessionId)
    if (!revived) this.hooks.onSessionCreated?.(session, pageId, sessionId)
    const ready = (async () => {
      await Promise.all([
        session.Page.enable(),
        session.DOM.enable(),
        session.Runtime.enable(),
        session.Accessibility.enable(),
      ])
      await this.backgroundSizes.ensure(sessionId, targetId)
      // A reconnect or detach while we waited makes this session stale.
      if (
        epoch !== this.connectionEpoch ||
        this.attaching.get(targetId)?.sessionId !== sessionId
      ) {
        throw new Error(`Page ${pageId} was detached while attaching.`)
      }
      this.sessions.set(targetId, sessionId)
      await this.hooks.onSessionAttached?.(session, pageId, sessionId)
    })()
      .catch((error: unknown) => {
        // Keep a session whose tab crashed for the next attach (see
        // crashedAttach) rather than leaving it attached and unused.
        if (
          isCrashed(error) &&
          epoch === this.connectionEpoch &&
          this.attaching.get(targetId)?.sessionId === sessionId
        ) {
          this.crashedAttach.set(targetId, sessionId)
        }
        throw error
      })
      .finally(() => {
        if (this.attaching.get(targetId)?.sessionId === sessionId) {
          this.attaching.delete(targetId)
        }
      })
    // Callers may stop awaiting (dialog / unresponsive); never leave the
    // background attach as an unhandled rejection.
    ready.catch(() => {})
    const pending: PendingAttach = { pageId, sessionId, ready }
    this.attaching.set(targetId, pending)
    return pending
  }

  private async awaitAttach(
    pending: PendingAttach,
  ): Promise<'ready' | 'dialog' | 'unresponsive'> {
    let unwatch = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        pending.ready.then(() => 'ready' as const),
        new Promise<'dialog'>((resolve) => {
          unwatch =
            this.hooks.watchDialog?.(pending.pageId, () => resolve('dialog')) ??
            unwatch
        }),
        new Promise<'unresponsive'>((resolve) => {
          timer = setTimeout(
            () => resolve('unresponsive'),
            ATTACH_RESPONSE_PROBE_MS,
          )
        }),
      ])
    } finally {
      unwatch()
      if (timer) clearTimeout(timer)
    }
  }

  private async ensureConnected(): Promise<boolean> {
    if (!this.cdp.isConnected()) {
      await this.waitForConnection()
    }

    const epoch = this.cdp.connectionEpoch()
    if (epoch !== this.connectionEpoch) {
      this.sessions.clear()
      this.attaching.clear()
      this.crashedAttach.clear()
      this.waking.clear()
      this.backgroundSizes.forgetAll()
      this.connectionEpoch = epoch
      return true
    }
    return false
  }

  private async waitForConnection(): Promise<void> {
    const deadline = Date.now() + 5000
    while (!this.cdp.isConnected() && Date.now() < deadline) {
      await delay(50)
    }
    if (!this.cdp.isConnected()) throw new Error('CDP not connected')
  }

  private findByTarget(targetId: string): PageInfo | undefined {
    for (const info of this.pages.values()) {
      if (info.targetId === targetId) return info
    }
    return undefined
  }

  private findByTab(tabId: number): PageInfo | undefined {
    for (const info of this.pages.values()) {
      if (info.tabId === tabId) return info
    }
    return undefined
  }

  private requireInfo(pageId: number): PageInfo {
    const info = this.pages.get(pageId)
    if (!info) {
      throw new Error(`Unknown page ${pageId}. List pages to see what is open.`)
    }
    return info
  }

  private updateFromTab(pageId: number, tab: ProtocolTabInfo): PageInfo {
    const info = this.requireInfo(pageId)
    const updated = pageInfoFromProtocol(pageId, tab, {
      windowId: info.windowId,
    })
    this.pages.set(pageId, updated)
    return updated
  }
}

/**
 * The browser gives a profile id only to regular profiles; private windows
 * share just the context name with the profile they belong to.
 */
function windowOwner(
  of: Pick<ProtocolTabInfo, 'browserProfileId' | 'browserContextId'>,
): string {
  return JSON.stringify([
    of.browserProfileId ?? null,
    of.browserContextId ?? null,
  ])
}

function samePageInfo(left: PageInfo, right: PageInfo): boolean {
  return (
    left.pageId === right.pageId &&
    left.targetId === right.targetId &&
    left.tabId === right.tabId &&
    left.url === right.url &&
    left.title === right.title &&
    left.isActive === right.isActive &&
    left.isLoading === right.isLoading &&
    left.loadProgress === right.loadProgress &&
    left.isPinned === right.isPinned &&
    left.windowId === right.windowId &&
    left.index === right.index &&
    left.groupId === right.groupId &&
    left.isPrivate === right.isPrivate
  )
}

/**
 * Projects the generated wire tab into Roo-owned page state so
 * compatibility-only protocol fields cannot escape through structured results.
 */
function pageInfoFromProtocol(
  pageId: number,
  tab: ProtocolTabInfo,
  fallback: { windowId?: number; url?: string } = {},
): PageInfo {
  const windowId = tab.windowId ?? fallback.windowId
  const url = tab.url || fallback.url || ''
  const hidden = EXCLUDED_URL_PREFIXES.some((prefix) => url.startsWith(prefix))
  return {
    pageId,
    targetId: tab.targetId,
    tabId: tab.tabId,
    url,
    title: tab.title,
    isActive: tab.isActive,
    isLoading: tab.isLoading,
    loadProgress: tab.loadProgress,
    isPinned: tab.isPinned,
    ...(windowId !== undefined && { windowId }),
    ...(tab.index !== undefined && { index: tab.index }),
    ...(tab.groupId !== undefined && { groupId: tab.groupId }),
    ...(hidden && { hidden: true as const }),
    ...(isPrivateWindow(tab) && { isPrivate: true as const }),
  }
}
