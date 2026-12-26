import type { CdpConnection } from './connection'
import { Input } from './input/input'
import { Navigation } from './navigation'
import { FrameRegistry } from './observer/frames'
import { Observer } from './observer/observer'
import { PageUiTracker } from './page-ui'
import { PageManager, type PageManagerHooks } from './pages'
import {
  captureScreenshotWithAnnotations,
  type ScreenshotCaptureOptions,
  type ScreenshotCaptureResult,
} from './screenshot'
import { watchUserInput } from './user-input'
import { WindowManager } from './windows'

export interface BrowserSessionHooks extends PageManagerHooks {}

/** Coordinates page registry, observation, input, navigation, and raw CDP access. */
export class BrowserSession {
  readonly pages: PageManager
  readonly windows: WindowManager
  /** Dialogs, file choosers and popups: browser UI outside the page DOM. */
  readonly pageUi: PageUiTracker
  private readonly frames: FrameRegistry
  private readonly observers = new Map<number, Observer>()

  constructor(
    private readonly connection: CdpConnection,
    hooks: BrowserSessionHooks = {},
  ) {
    this.frames = new FrameRegistry(connection)
    this.windows = new WindowManager(connection)
    this.pageUi = new PageUiTracker(connection)
    this.pages = new PageManager(connection, {
      ...hooks,
      onPageDetached: (pageId) => {
        this.pageUi.forgetPage(pageId)
        hooks.onPageDetached?.(pageId)
      },
      // Bind before domains are enabled: enabling can be what surfaces a
      // dialog, and its event must already map to this page.
      onSessionCreated: (session, pageId, sessionId) => {
        this.pageUi.bindPage(
          pageId,
          sessionId,
          this.pages.getInfo(pageId)?.targetId,
        )
        // Inspector reports a renderer crash, which fails the calls waiting
        // on the tab instead of leaving them unanswered (backends/cdp.ts).
        session.Inspector?.enable?.().catch(() => {})
        hooks.onSessionCreated?.(session, pageId, sessionId)
      },
      onSessionAttached: async (session, pageId, sessionId) => {
        await this.frames.registerPage(session, pageId, sessionId)
        await hooks.onSessionAttached?.(session, pageId, sessionId)
      },
      watchDialog: (pageId, listener) => this.watchDialog(pageId, listener),
      isAskingToLeave: (pageId) =>
        this.pageUi.pendingDialog(pageId)?.type === 'beforeunload',
    })
    this.connection.Target.on('detachedFromTarget', (params) => {
      if (params.sessionId) this.pages.detachSession(params.sessionId)
    })
  }

  /** Per-page observation (snapshot + diff), created lazily and cached. */
  observe(pageId: number): Observer {
    let observer = this.observers.get(pageId)
    if (!observer) {
      observer = new Observer(this.pages, this.frames, pageId)
      this.observers.set(pageId, observer)
    }
    return observer
  }

  /** The action layer (click/fill/type/...) for a page, sharing its observation refs. */
  input(pageId: number): Input {
    return new Input(this.observe(pageId), this.pages, pageId)
  }

  /** Navigation (url/back/forward/reload) for a page; load waits stop at a dialog. */
  nav(pageId: number): Navigation {
    return new Navigation(this.pages, pageId, (listener) =>
      this.watchDialog(pageId, listener),
    )
  }

  /**
   * Runs `source` before any script of the page's cross-origin frames, which a
   * script added to the page's own session does not reach.
   */
  runFirstInCrossOriginFrames(pageId: number, source: string): Promise<void> {
    return this.frames.runFirstInFrames(pageId, source)
  }

  /** Calls `listener` now if a dialog is open on the page, else when one opens. */
  private watchDialog(pageId: number, listener: () => void): () => void {
    if (this.pageUi.pendingDialog(pageId)) {
      listener()
      return () => {}
    }
    return this.pageUi.onDialog(pageId, () => listener())
  }

  /** Captures a page screenshot, optionally overlaying current snapshot refs. */
  async screenshot(
    pageId: number,
    options: ScreenshotCaptureOptions = {},
  ): Promise<ScreenshotCaptureResult> {
    const { session } = await this.pages.getSession(pageId)
    return captureScreenshotWithAnnotations({
      pageSession: session,
      observer: this.observe(pageId),
      options,
    })
  }

  /** Captures only while `pageId` still resolves to the expected CDP target. */
  async screenshotForTarget(
    pageId: number,
    targetId: string,
    options: ScreenshotCaptureOptions = {},
  ): Promise<ScreenshotCaptureResult | null> {
    const selected = this.pages.getInfo(pageId)
    if (!selected || selected.targetId !== targetId) return null
    let resolved: Awaited<ReturnType<PageManager['getSession']>>
    try {
      resolved = await this.pages.getSession(pageId)
    } catch (error) {
      const current = this.pages.getInfo(pageId)
      if (!current || current.targetId !== targetId) return null
      throw error
    }
    const { session, targetId: currentTargetId } = resolved
    if (currentTargetId !== targetId) return null
    const capture = await captureScreenshotWithAnnotations({
      pageSession: session,
      observer: this.observe(pageId),
      options,
    })
    const current = await this.pages.refresh(pageId)
    return current?.targetId === targetId ? capture : null
  }

  /** The page a frame is in, however deep; undefined once either is gone. */
  async pageOfFrame(
    frameId: string,
  ): Promise<{ targetId: string; tabId?: number } | undefined> {
    const infoOf = async (targetId: string | undefined) =>
      targetId === undefined
        ? undefined
        : (
            await this.connection.Target.getTargetInfo({ targetId }).catch(
              () => undefined,
            )
          )?.targetInfo
    let info =
      (await infoOf(frameId)) ??
      (await infoOf(await this.frames.targetOfFrame(frameId)))
    while (info?.type === 'iframe') info = await infoOf(info.parentId)
    return info && { targetId: info.targetId, tabId: info.tabId }
  }

  /** Tells when the user does something in a page no agent works in. */
  async watchUserInput(
    pageId: number,
    onInput: () => void,
  ): Promise<() => void> {
    const page = await this.pages.getSession(pageId)
    const frames = await Promise.all(
      this.frames
        .attachedFrames()
        .map(async ({ frameId, sessionId }) =>
          (await this.pageOfFrame(frameId))?.targetId === page.targetId
            ? sessionId
            : [],
        ),
    )
    return await watchUserInput(
      this.connection,
      [page.sessionId, ...frames.flat()],
      onInput,
    )
  }

  /** Raw CDP escape hatch for `run` code, e.g. cdp("Page.navigate", { url }). */
  async cdp(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    return this.connection.rawSend(method, params ?? {}, sessionId)
  }

  /** Raw CDP escape hatch that sends already-validated JSON params verbatim. */
  async cdpJson(
    method: string,
    paramsJson: string,
    sessionId?: string,
  ): Promise<unknown> {
    return this.connection.rawSendJson(method, paramsJson, sessionId)
  }

  /** Page-scoped raw CDP for CLI/run callers that start from a Roo page id. */
  async cdpJsonForPage(
    pageId: number,
    method: string,
    paramsJson: string,
  ): Promise<unknown> {
    const { sessionId } = await this.pages.getSession(pageId)
    return this.connection.rawSendJson(method, paramsJson, sessionId)
  }

  isConnected(): boolean {
    return this.connection.isConnected()
  }

  /** Exposes the typed root CDP domains for server-side lifecycle integrations. */
  get protocol(): CdpConnection {
    return this.connection
  }

  /** Identifies reconnects so lifecycle consumers can rebuild cached browser state. */
  connectionEpoch(): number {
    return this.connection.connectionEpoch()
  }

  async dispose(): Promise<void> {}
}
