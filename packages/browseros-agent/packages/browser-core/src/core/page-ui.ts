import type {
  FileChooserOpenedEvent,
  JavascriptDialogOpeningEvent,
  WindowOpenEvent,
} from '@browseros/cdp-protocol/domains/page'
import type { TargetCreatedEvent } from '@browseros/cdp-protocol/domains/target'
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
}

type SessionEventSource = Required<Pick<CdpConnection, 'onSessionEvent'>>

const MAX_POPUPS = 50

export class PageUiTracker {
  private readonly pageBySession = new Map<SessionId, number>()
  private readonly sessionByPage = new Map<number, SessionId>()
  private readonly targetByPage = new Map<number, string>()
  private readonly dialogs = new Map<number, PendingDialog>()
  private readonly choosers = new Map<number, FileChooserRequest>()
  private readonly armedChoosers = new Set<number>()
  private readonly dialogListeners = new Set<(dialog: PendingDialog) => void>()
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

  /** Called when a page goes away so stale dialogs cannot be reported. */
  forgetPage(pageId: number): void {
    const sessionId = this.sessionByPage.get(pageId)
    if (sessionId) this.pageBySession.delete(sessionId)
    this.sessionByPage.delete(pageId)
    this.targetByPage.delete(pageId)
    this.dialogs.delete(pageId)
    this.choosers.delete(pageId)
    this.armedChoosers.delete(pageId)
  }

  pendingDialog(pageId: number): PendingDialog | undefined {
    this.syncEpoch()
    return this.dialogs.get(pageId)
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
          (openerPageId === undefined || popup.openerPageId === openerPageId) &&
          sameUrlish(popup.url, url),
      )
    if (pending) {
      pending.targetId = targetId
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
      this.choosers.delete(pageId)
      this.armedChoosers.delete(pageId)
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
