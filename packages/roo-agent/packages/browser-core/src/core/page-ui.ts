import type {
  FileChooserOpenedEvent,
  JavascriptDialogOpeningEvent,
  WindowOpenEvent,
} from '@roo/cdp-protocol/domains/page'
import type { TargetCreatedEvent } from '@roo/cdp-protocol/domains/target'
import type { CdpConnection, SessionId } from './connection'

/**
 * Browser UI that is not part of the page DOM but blocks or redirects the
 * agent: JavaScript dialogs, intercepted file choosers and popups.
 *
 * CDP reports these as events on a page's flattened session. In this codebase
 * `connection.session(id).Page.on(...)` handlers are connection-global (every
 * session's events reach them), so this tracker subscribes once to
 * session-tagged events and keys state by session id. PageManager tells it
 * which stable page id owns a session when it attaches (see BrowserSession),
 * which is also why only pages a tool has touched are tracked: a session that
 * was never attached sends no events.
 *
 * A pending JavaScript dialog blocks the renderer's main thread, so any CDP
 * call that needs the page (Runtime, DOM, Accessibility, input acks) hangs
 * until the dialog is answered. Tools consult `pendingDialog()` before such
 * calls and race actions against `onDialog()` so they return instead.
 */

export type DialogType = JavascriptDialogOpeningEvent['type']

export interface PendingDialog {
  pageId: number
  type: DialogType
  message: string
  defaultPrompt?: string
  url: string
  /** True when the browser also shows its own dialog UI for it. */
  hasBrowserHandler: boolean
  openedAt: number
}

export interface FileChooserRequest {
  pageId: number
  mode: FileChooserOpenedEvent['mode']
  /** Present when an <input type=file> opened the chooser. */
  backendNodeId?: number
  frameId: string
  /** Session of the cross-site frame that opened it, when not the page's. */
  frameSession?: SessionId
  openedAt: number
}

export interface PopupRecord {
  /** Monotonic sequence so callers can ask "what opened since I started". */
  seq: number
  at: number
  /** Opener page, when it is a page this tracker has attached. */
  openerPageId?: number
  openerTargetId?: string
  /** The new page target, once Target.targetCreated has reported it. */
  targetId?: string
  url: string
  /** From Page.windowOpen; absent when only targetCreated was seen. */
  userGesture?: boolean
  /**
   * The agent whose own action opened it (a TabCaller id, set by browser-mcp
   * tab-guard.ts). Absent for a popup the user opened.
   */
  openedBy?: string
  /** A middle click, which sends no Page.windowOpen and no openerId. */
  middleClick?: boolean
}

/**
 * A main-frame navigation the page's server has not answered yet. Until it
 * does, Chromium holds every renderer-bound command on the tab (Runtime, DOM,
 * Accessibility, input): a server that never answers holds them forever.
 */
export interface PendingNavigation {
  pageId: number
  url: string
  startedAt: number
}

type SessionEventSource = Required<Pick<CdpConnection, 'onSessionEvent'>>

const MAX_POPUPS = 50
const MAX_HEADINGS = 20

/**
 * How long after Page.windowOpen its new target may still be reported. A popup
 * the browser blocked never gets one, and a tab the user opens at the same
 * address later on must not be taken for it.
 */
const POPUP_TARGET_WAIT_MS = 10_000
/** A middle click's new tab appears right away; later tabs are not its own. */
const MIDDLE_CLICK_TARGET_WAIT_MS = 1_000

export class PageUiTracker {
  private readonly pageBySession = new Map<SessionId, number>()
  private readonly sessionByPage = new Map<number, SessionId>()
  private readonly targetByPage = new Map<number, string>()
  private readonly dialogs = new Map<number, PendingDialog>()
  private readonly navigations = new Map<number, PendingNavigation>()
  private readonly headings = new Map<number, string[]>()
  private readonly choosers = new Map<number, FileChooserRequest>()
  private readonly armedChoosers = new Set<number>()
  private readonly dialogListeners = new Set<(dialog: PendingDialog) => void>()
  private readonly pageChangeListeners = new Set<(pageId: number) => void>()
  private readonly chooserListeners = new Set<
    (request: FileChooserRequest) => void
  >()
  private readonly popups: PopupRecord[] = []
  private nextSeq = 1
  private epoch: number
  private discoveryEpoch = -1
  private readonly events: SessionEventSource | null

  constructor(private readonly connection: CdpConnection) {
    this.epoch = connection.connectionEpoch?.() ?? 0
    this.events = connection.onSessionEvent
      ? (connection as SessionEventSource)
      : null
    if (!this.events) return

    this.events.onSessionEvent('Target.attachedToTarget', (raw, parent) => {
      const event = raw as {
        sessionId?: SessionId
        targetInfo?: { type?: string }
      }
      if (event.targetInfo?.type !== 'iframe' || !event.sessionId || !parent) {
        return
      }
      const pageId = this.pageFor(parent)
      if (pageId !== undefined) {
        this.pageBySession.set(event.sessionId, pageId)
        if (this.armedChoosers.has(pageId)) {
          this.connection
            .session(event.sessionId)
            .Page.setInterceptFileChooserDialog({ enabled: true })
            .catch(() => {})
        }
      }
    })
    this.events.onSessionEvent('Page.javascriptDialogOpening', (raw, sid) => {
      const pageId = this.pageFor(sid)
      if (pageId === undefined) return
      const event = raw as JavascriptDialogOpeningEvent
      const dialog: PendingDialog = {
        pageId,
        type: event.type,
        message: event.message,
        ...(event.defaultPrompt !== undefined && {
          defaultPrompt: event.defaultPrompt,
        }),
        url: event.url,
        hasBrowserHandler: event.hasBrowserHandler,
        openedAt: Date.now(),
      }
      this.dialogs.set(pageId, dialog)
      for (const listener of [...this.dialogListeners]) listener(dialog)
    })
    this.events.onSessionEvent('Page.javascriptDialogClosed', (_raw, sid) => {
      const pageId = this.pageFor(sid)
      if (pageId !== undefined) this.dialogs.delete(pageId)
    })
    this.events.onSessionEvent('Page.frameStartedNavigating', (raw, sid) => {
      const event = raw as {
        frameId?: string
        url?: string
        navigationType?: string
      }
      // Same-document navigations never wait on the server.
      if (event.navigationType?.startsWith('same')) return
      this.dropChooserOnNavigation(sid, event.frameId)
      const pageId = this.mainFrameOf(sid, event.frameId)
      if (pageId === undefined) return
      this.navigations.set(pageId, {
        pageId,
        url: event.url ?? '',
        startedAt: Date.now(),
      })
      this.noteHeading(pageId, event.url ?? '')
      this.notifyPageChange(pageId)
    })
    const settled = (pageId: number | undefined) => {
      if (pageId !== undefined) this.navigations.delete(pageId)
    }
    this.events.onSessionEvent('Page.frameNavigated', (raw, sid) => {
      const frame = (raw as { frame?: { id?: string; parentId?: string } })
        .frame
      this.dropChooserOnNavigation(sid, frame?.id)
      if (!frame?.parentId) settled(this.mainFrameOf(sid, frame?.id))
    })
    this.events.onSessionEvent('Page.frameStoppedLoading', (raw, sid) =>
      settled(this.mainFrameOf(sid, (raw as { frameId?: string }).frameId)),
    )
    this.events.onSessionEvent('Page.navigatedWithinDocument', (raw, sid) =>
      settled(this.mainFrameOf(sid, (raw as { frameId?: string }).frameId)),
    )
    this.events.onSessionEvent('Page.fileChooserOpened', (raw, sid) => {
      const pageId = this.pageFor(sid)
      if (pageId === undefined) return
      const event = raw as FileChooserOpenedEvent
      const request: FileChooserRequest = {
        pageId,
        mode: event.mode,
        ...(event.backendNodeId !== undefined && {
          backendNodeId: event.backendNodeId,
        }),
        frameId: event.frameId,
        ...(sid !== this.sessionByPage.get(pageId) && { frameSession: sid }),
        openedAt: Date.now(),
      }
      this.choosers.set(pageId, request)
      for (const listener of [...this.chooserListeners]) listener(request)
    })
    this.events.onSessionEvent('Page.windowOpen', (raw, sid) => {
      const pageId = this.pageFor(sid)
      if (pageId === undefined) return
      const event = raw as WindowOpenEvent
      this.pushPopup({
        openerPageId: pageId,
        ...(this.targetByPage.has(pageId) && {
          openerTargetId: this.targetByPage.get(pageId),
        }),
        url: event.url,
        userGesture: event.userGesture,
      })
    })
    // Target.targetCreated is a root-session event (needs setDiscoverTargets).
    connection.Target.on('targetCreated', (raw) => {
      const { targetInfo } = raw as TargetCreatedEvent
      if (targetInfo.type !== 'page') return
      this.recordTargetCreated(
        targetInfo.targetId,
        targetInfo.url,
        targetInfo.openerId,
      )
    })
    connection.Target.on('detachedFromTarget', (params) => {
      if (params.sessionId) this.forgetSession(params.sessionId)
    })
  }

  /** False when the transport cannot tag events with their session (test fakes). */
  get supported(): boolean {
    return this.events !== null
  }

  /** Called by BrowserSession when PageManager attaches a page session. */
  bindPage(pageId: number, sessionId: SessionId, targetId?: string): void {
    this.syncEpoch()
    const previous = this.sessionByPage.get(pageId)
    if (previous && previous !== sessionId) this.forgetSession(previous)
    this.pageBySession.set(sessionId, pageId)
    this.sessionByPage.set(pageId, sessionId)
    if (targetId) this.targetByPage.set(pageId, targetId)
  }

  /**
   * Notes a middle click in `pageId`: Chromium opens its link in a new tab
   * without Page.windowOpen or an openerId, so the next page target is paired
   * with this page in recordTargetCreated.
   */
  noteMiddleClick(pageId: number): void {
    for (let index = this.popups.length - 1; index >= 0; index--) {
      const popup = this.popups[index]
      if (
        popup?.middleClick &&
        popup.targetId === undefined &&
        popup.openerPageId === pageId
      ) {
        this.popups.splice(index, 1)
      }
    }
    this.pushPopup({
      openerPageId: pageId,
      ...(this.targetByPage.has(pageId) && {
        openerTargetId: this.targetByPage.get(pageId),
      }),
      url: '',
      middleClick: true,
    })
  }

  /** Called when a page goes away so stale dialogs cannot be reported. */
  forgetPage(pageId: number): void {
    for (const [sessionId, owner] of this.pageBySession) {
      if (owner === pageId) this.pageBySession.delete(sessionId)
    }
    this.sessionByPage.delete(pageId)
    this.targetByPage.delete(pageId)
    this.dialogs.delete(pageId)
    this.navigations.delete(pageId)
    this.headings.delete(pageId)
    this.choosers.delete(pageId)
    this.armedChoosers.delete(pageId)
    this.notifyPageChange(pageId)
  }

  /** Notes that the page was sent to `url`, wherever the server takes it. */
  noteHeading(pageId: number, url: string): void {
    if (!url) return
    const urls = this.headings.get(pageId) ?? []
    this.headings.set(pageId, urls)
    urls.push(url)
    if (urls.length > MAX_HEADINGS) urls.shift()
  }

  /**
   * Where the page was sent, oldest first: the addresses asked for, which a
   * redirect (to a sign-in page, say) leaves no other trace of.
   */
  headingsOf(pageId: number): readonly string[] {
    return this.headings.get(pageId) ?? []
  }

  /**
   * Subscribes to `pageId` leaving its current document: a main-frame
   * navigation starting, or the page or its session going away. Lets work
   * tied to one document be dropped before it could report stale results.
   */
  onPageChange(pageId: number, listener: () => void): () => void {
    const wrapped = (changed: number) => {
      if (changed === pageId) listener()
    }
    this.pageChangeListeners.add(wrapped)
    return () => this.pageChangeListeners.delete(wrapped)
  }

  private notifyPageChange(pageId: number): void {
    for (const listener of [...this.pageChangeListeners]) listener(pageId)
  }

  pendingDialog(pageId: number): PendingDialog | undefined {
    this.syncEpoch()
    return this.dialogs.get(pageId)
  }

  /** The main-frame navigation still waiting for its server, if any. */
  pendingNavigation(pageId: number): PendingNavigation | undefined {
    this.syncEpoch()
    return this.navigations.get(pageId)
  }

  pendingDialogs(): PendingDialog[] {
    this.syncEpoch()
    return [...this.dialogs.values()]
  }

  /** Marks a dialog answered right away; javascriptDialogClosed confirms it. */
  clearDialog(pageId: number): void {
    this.dialogs.delete(pageId)
  }

  /** Subscribes to dialogs opening on one page (or every page when undefined). */
  onDialog(
    pageId: number | undefined,
    listener: (dialog: PendingDialog) => void,
  ): () => void {
    const wrapped = (dialog: PendingDialog) => {
      if (pageId === undefined || dialog.pageId === pageId) listener(dialog)
    }
    this.dialogListeners.add(wrapped)
    return () => this.dialogListeners.delete(wrapped)
  }

  pendingFileChooser(pageId: number): FileChooserRequest | undefined {
    this.syncEpoch()
    return this.choosers.get(pageId)
  }

  takeFileChooser(pageId: number): FileChooserRequest | undefined {
    const request = this.choosers.get(pageId)
    this.choosers.delete(pageId)
    return request
  }

  onFileChooser(
    pageId: number,
    listener: (request: FileChooserRequest) => void,
  ): () => void {
    const wrapped = (request: FileChooserRequest) => {
      if (request.pageId === pageId) listener(request)
    }
    this.chooserListeners.add(wrapped)
    return () => this.chooserListeners.delete(wrapped)
  }

  /** Records whether this page's file choosers are being intercepted. */
  setChooserArmed(pageId: number, armed: boolean): void {
    if (armed) this.armedChoosers.add(pageId)
    else this.armedChoosers.delete(pageId)
  }

  isChooserArmed(pageId: number): boolean {
    this.syncEpoch()
    return this.armedChoosers.has(pageId)
  }

  /** Current popup sequence; pass to popupsSince() after an action. */
  popupCursor(): number {
    return this.nextSeq
  }

  popupsSince(cursor: number): PopupRecord[] {
    return this.popups.filter((popup) => popup.seq >= cursor)
  }

  recentPopups(): PopupRecord[] {
    return [...this.popups]
  }

  /**
   * Turns on Target.targetCreated for this connection once per epoch. Discovery
   * only adds events; it does not attach to or change any target.
   */
  async ensureTargetDiscovery(): Promise<void> {
    this.syncEpoch()
    if (this.discoveryEpoch === this.epoch) return
    await this.connection.Target.setDiscoverTargets({ discover: true })
    this.discoveryEpoch = this.epoch
  }

  /**
   * Subscribes to one CDP event emitted by one page's session. Returns null
   * when the page has no attached session yet or the transport cannot tag
   * events with their session.
   */
  onPageEvent(
    pageId: number,
    method: string,
    handler: (params: unknown) => void,
  ): (() => void) | null {
    const sessionId = this.sessionByPage.get(pageId)
    if (!this.events || !sessionId) return null
    return this.events.onSessionEvent(method, (params, sid) => {
      if (sid === sessionId) handler(params)
    })
  }

  private recordTargetCreated(
    targetId: string,
    url: string,
    openerId: string | undefined,
  ): void {
    const openerPageId =
      openerId === undefined ? undefined : this.pageForTarget(openerId)
    // Page.windowOpen usually lands first; complete that record instead of
    // adding a second one for the same popup.
    const pending = [...this.popups]
      .reverse()
      .find(
        (popup) =>
          popup.targetId === undefined &&
          Date.now() - popup.at <
            (popup.middleClick
              ? MIDDLE_CLICK_TARGET_WAIT_MS
              : POPUP_TARGET_WAIT_MS) &&
          (openerPageId === undefined || popup.openerPageId === openerPageId) &&
          sameUrlish(popup.url, url),
      )
    if (pending) {
      pending.targetId = targetId
      if (!pending.url) pending.url = url
      if (openerId) pending.openerTargetId = openerId
      return
    }
    if (!openerId) return
    this.pushPopup({
      ...(openerPageId !== undefined && { openerPageId }),
      openerTargetId: openerId,
      targetId,
      url,
    })
  }

  private pushPopup(popup: Omit<PopupRecord, 'seq' | 'at'>): void {
    this.popups.push({ ...popup, seq: this.nextSeq++, at: Date.now() })
    while (this.popups.length > MAX_POPUPS) this.popups.shift()
  }

  private pageFor(sessionId: SessionId): number | undefined {
    this.syncEpoch()
    return this.pageBySession.get(sessionId)
  }

  /** The page whose main frame `frameId` is (a tab's main frame id is its target id). */
  private mainFrameOf(
    sessionId: SessionId,
    frameId: string | undefined,
  ): number | undefined {
    const pageId = this.pageFor(sessionId)
    if (pageId === undefined || !frameId) return undefined
    return this.targetByPage.get(pageId) === frameId ? pageId : undefined
  }

  /** A chooser belongs to one document; a navigation of it or its page drops it. */
  private dropChooserOnNavigation(
    sessionId: SessionId,
    frameId: string | undefined,
  ): void {
    const pageId = this.pageFor(sessionId)
    if (pageId === undefined) return
    const chooser = this.choosers.get(pageId)
    if (!chooser) return
    const mainSession = this.sessionByPage.get(pageId)
    const mainFrame = this.targetByPage.get(pageId)
    if (
      sessionId === mainSession &&
      (frameId === undefined || frameId === mainFrame)
    ) {
      this.choosers.delete(pageId)
      return
    }
    if (frameId !== undefined && chooser.frameId === frameId) {
      this.choosers.delete(pageId)
    }
  }

  private pageForTarget(targetId: string): number | undefined {
    for (const [pageId, target] of this.targetByPage) {
      if (target === targetId) return pageId
    }
    return undefined
  }

  private forgetSession(sessionId: SessionId): void {
    const pageId = this.pageBySession.get(sessionId)
    this.pageBySession.delete(sessionId)
    if (pageId === undefined) return
    if (this.sessionByPage.get(pageId) === sessionId) {
      this.sessionByPage.delete(pageId)
      this.dialogs.delete(pageId)
      this.navigations.delete(pageId)
      this.choosers.delete(pageId)
      this.armedChoosers.delete(pageId)
      this.notifyPageChange(pageId)
    } else if (this.choosers.get(pageId)?.frameSession === sessionId) {
      this.choosers.delete(pageId)
    }
  }

  /** A reconnect invalidates every session id, so all session-keyed state goes. */
  private syncEpoch(): void {
    const epoch = this.connection.connectionEpoch?.() ?? 0
    if (epoch === this.epoch) return
    this.epoch = epoch
    this.pageBySession.clear()
    this.sessionByPage.clear()
    this.targetByPage.clear()
    this.dialogs.clear()
    this.navigations.clear()
    this.choosers.clear()
    this.armedChoosers.clear()
  }
}

/**
 * window.open() reports the URL as requested, while the target may report the
 * resolved URL or about:blank before its first navigation commits.
 */
function sameUrlish(requested: string, created: string): boolean {
  if (!requested || !created || created === 'about:blank') return true
  if (requested === created) return true
  try {
    return new URL(requested).href === new URL(created).href
  } catch {
    return false
  }
}
