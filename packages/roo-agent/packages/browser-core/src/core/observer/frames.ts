import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { CdpConnection, FrameId, SessionId } from '../connection'

interface AttachedParams {
  sessionId: SessionId
  targetInfo?: { type?: string; targetId: string }
  waitingForDebugger?: boolean
}

interface DetachedParams {
  sessionId: SessionId
}

export interface FrameTarget {
  session: ProtocolApi
  sessionId: SessionId
  axParams: { frameId?: FrameId }
  /** Set when the frame runs in its own process, where node ids are its own. */
  frameSession?: SessionId
  /** Set when the frame's document is the session's top document. */
  sessionTopDocument?: boolean
}

/** How long to search the open pages for a frame. */
const FRAME_SEARCH_MS = 1_000

interface FrameTree {
  frame: { id: string }
  childFrames?: FrameTree[]
}

function hasFrame(tree: FrameTree, frameId: FrameId): boolean {
  return (
    tree.frame.id === frameId ||
    (tree.childFrames ?? []).some((child) => hasFrame(child, frameId))
  )
}

/**
 * Tracks out-of-process iframe (OOPIF) sessions via flat auto-attach and resolves any frame to the
 * right CDP session + params. OOPIF sessions are keyed globally by frameId — Chrome reuses the
 * frameId as the OOPIF targetId, which is globally unique — so the owning page never has to be
 * threaded through. Same-origin frames are reached through their page session with a frameId param.
 * Mirrors agent-browser's resolve_ax_session / resolve_frame_session split, unified here.
 */
export class FrameRegistry {
  private readonly oopifSessions = new Map<FrameId, SessionId>()
  private readonly pageSessions = new Map<number, SessionId>()
  /** Frames that share a session of another process, e.g. same-site frames inside a cross-site frame. */
  private readonly frameOwners = new Map<FrameId, SessionId>()
  /** Which page each page or frame session belongs to. */
  private readonly pageOfSession = new Map<SessionId, number>()
  /** Cross-site frame sessions of each page, by frame id. */
  private readonly ownFramesByPage = new Map<number, Set<FrameId>>()
  private readonly frameBySession = new Map<SessionId, FrameId>()
  /** Script that frames below a session run before their own; see runFirstInFrames. */
  private readonly firstScripts = new Map<SessionId, string>()

  constructor(private readonly cdp: CdpConnection) {
    if (this.cdp.onSessionEvent) {
      this.cdp.onSessionEvent('Target.attachedToTarget', (params, parent) => {
        void this.onAttached(params as AttachedParams, parent)
      })
    } else {
      this.cdp.Target.on('attachedToTarget', (params) => {
        void this.onAttached(params as AttachedParams)
      })
    }
    this.cdp.Target.on('detachedFromTarget', (params) => {
      this.onDetached(params as DetachedParams)
    })
  }

  /** Record a page's session and enable cross-origin iframe attachment on it. */
  async registerPage(
    pageSession: ProtocolApi,
    pageId: number,
    sessionId: SessionId,
  ): Promise<void> {
    this.pageSessions.set(pageId, sessionId)
    this.pageOfSession.set(sessionId, pageId)
    await pageSession.Target.setAutoAttach({
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => {})
  }

  /** Forget everything held for a page that has gone away. */
  forgetPage(pageId: number): void {
    const pageSession = this.pageSessions.get(pageId)
    const sessions = new Set<SessionId>()
    if (pageSession !== undefined) sessions.add(pageSession)
    for (const [sessionId, id] of this.pageOfSession) {
      if (id === pageId) sessions.add(sessionId)
    }
    this.pageSessions.delete(pageId)
    this.ownFramesByPage.delete(pageId)
    for (const sessionId of sessions) {
      this.pageOfSession.delete(sessionId)
      this.firstScripts.delete(sessionId)
      const frameId = this.frameBySession.get(sessionId)
      this.frameBySession.delete(sessionId)
      if (frameId !== undefined) this.oopifSessions.delete(frameId)
    }
    for (const [frameId, sessionId] of this.frameOwners) {
      if (sessions.has(sessionId) || !this.pageOfSession.has(sessionId)) {
        this.frameOwners.delete(frameId)
      }
    }
  }

  /**
   * Makes every cross-origin frame of the page, at any depth, run `source`
   * before its own scripts: a script added to the page's session does not
   * reach frames in other processes. Call it before the page navigates.
   */
  async runFirstInFrames(pageId: number, source: string): Promise<void> {
    const sessionId = this.pageSessions.get(pageId)
    if (sessionId === undefined) {
      throw new Error(`Page ${pageId} has no attached session`)
    }
    await this.holdFrames(sessionId, source)
  }

  /** New frames below `sessionId` wait until onAttached has given them `source`. */
  private holdFrames(sessionId: SessionId, source: string): Promise<void> {
    this.firstScripts.set(sessionId, source)
    return this.cdp.session(sessionId).Target.setAutoAttach({
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    })
  }

  /** The page session and every cross-origin frame session inside it, at any depth. */
  sessionIdsForPage(pageId: number): SessionId[] {
    const found: SessionId[] = []
    for (const [sessionId, id] of this.pageOfSession) {
      if (id === pageId) found.push(sessionId)
    }
    return found
  }

  /**
   * main frame → page session, no frameId. cross-origin OOPIF → its dedicated session, no frameId.
   * same-origin iframe → page session WITH a frameId param.
   */
  resolveFrameTarget(
    pageId: number,
    frameId: FrameId | undefined,
    ownerSession?: SessionId,
  ): FrameTarget {
    const pageSessionId = this.pageSessions.get(pageId)
    if (pageSessionId === undefined) {
      throw new Error(`Page ${pageId} has no attached session`)
    }
    if (frameId === undefined) {
      return {
        session: this.cdp.session(pageSessionId),
        sessionId: pageSessionId,
        axParams: {},
        sessionTopDocument: true,
      }
    }
    const oopif = this.oopifSessions.get(frameId)
    if (oopif) {
      return {
        session: this.cdp.session(oopif),
        sessionId: oopif,
        axParams: {},
        frameSession: oopif,
        sessionTopDocument: true,
      }
    }
    const owner =
      this.frameOwners.get(frameId) ??
      (ownerSession !== undefined && ownerSession !== pageSessionId
        ? ownerSession
        : undefined)
    if (owner !== undefined && owner !== pageSessionId) {
      this.frameOwners.set(frameId, owner)
      return {
        session: this.cdp.session(owner),
        sessionId: owner,
        axParams: { frameId },
        frameSession: owner,
      }
    }
    return {
      session: this.cdp.session(pageSessionId),
      sessionId: pageSessionId,
      axParams: { frameId },
    }
  }

  /** Frame ids of the page's frames that run in their own process. */
  ownFrameIds(pageId: number): FrameId[] {
    return [...(this.ownFramesByPage.get(pageId) ?? [])]
  }

  /** The session with this id when it is currently attached to `pageId`. */
  sessionOfPage(pageId: number, sessionId: SessionId): ProtocolApi | undefined {
    return this.pageOfSession.get(sessionId) === pageId
      ? this.cdp.session(sessionId)
      : undefined
  }

  /**
   * The target whose document `frameId` is part of, for a frame that is not a
   * target itself: the page, or the cross-origin iframe around it. Only looks
   * in attached pages, and gives up on ones too busy to answer.
   */
  async targetOfFrame(frameId: FrameId): Promise<string | undefined> {
    const sessions = [
      ...this.pageSessions.values(),
      ...this.oopifSessions.values(),
    ]
    const found = Promise.any(
      sessions.map(async (sessionId) => {
        const { frameTree } = await this.cdp
          .session(sessionId)
          .Page.getFrameTree()
        if (!hasFrame(frameTree, frameId)) throw new Error('not in this page')
        return frameTree.frame.id
      }),
    ).catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const gaveUp = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), FRAME_SEARCH_MS)
    })
    return await Promise.race([found, gaveUp]).finally(() =>
      clearTimeout(timer),
    )
  }

  private async onAttached(
    params: AttachedParams,
    parent?: SessionId,
  ): Promise<void> {
    const session = this.cdp.session(params.sessionId)
    if (params.targetInfo?.type !== 'iframe') {
      // Holding frames holds the page's workers too.
      if (params.waitingForDebugger) {
        await session.Runtime.runIfWaitingForDebugger().catch(() => {})
      }
      return
    }
    const frameId = params.targetInfo.targetId
    this.oopifSessions.set(frameId, params.sessionId)
    this.frameBySession.set(params.sessionId, frameId)
    const pageId = parent ? this.pageOfSession.get(parent) : undefined
    if (pageId !== undefined) {
      this.pageOfSession.set(params.sessionId, pageId)
      let frames = this.ownFramesByPage.get(pageId)
      if (!frames) {
        frames = new Set()
        this.ownFramesByPage.set(pageId, frames)
      }
      frames.add(frameId)
    }
    const source = parent && this.firstScripts.get(parent)
    if (source) {
      // Sent in this order without waiting for replies: a held frame may
      // answer only once it runs.
      session.Page.enable().catch(() => {})
      session.Page.addScriptToEvaluateOnNewDocument({ source }).catch(() => {})
      this.holdFrames(params.sessionId, source).catch(() => {})
    } else {
      // Frames inside this one are separate targets of its session.
      session.Target.setAutoAttach({
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      }).catch(() => {})
    }
    if (params.waitingForDebugger) {
      await session.Runtime.runIfWaitingForDebugger().catch(() => {})
    }
    await session.DOM.enable().catch(() => {})
    await session.Accessibility.enable().catch(() => {})
  }

  private onDetached(params: DetachedParams): void {
    this.firstScripts.delete(params.sessionId)
    const pageId = this.pageOfSession.get(params.sessionId)
    this.pageOfSession.delete(params.sessionId)
    const frameId = this.frameBySession.get(params.sessionId)
    this.frameBySession.delete(params.sessionId)
    if (pageId !== undefined && frameId !== undefined) {
      const owner = this.oopifSessions.get(frameId)
      if (owner === undefined || owner === params.sessionId) {
        const frames = this.ownFramesByPage.get(pageId)
        if (frames) {
          frames.delete(frameId)
          if (frames.size === 0) this.ownFramesByPage.delete(pageId)
        }
      }
    }
    for (const [frameId, sessionId] of this.oopifSessions) {
      if (sessionId === params.sessionId) this.oopifSessions.delete(frameId)
    }
    for (const [frameId, sessionId] of this.frameOwners) {
      if (sessionId === params.sessionId) this.frameOwners.delete(frameId)
    }
  }
}
