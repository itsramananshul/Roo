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
  axParams: { frameId?: FrameId }
  /** Set when the frame runs in its own process, where node ids are its own. */
  frameSession?: SessionId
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
  private readonly parentBySession = new Map<SessionId, SessionId>()
  private readonly pageSessions = new Map<number, SessionId>()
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
    await pageSession.Target.setAutoAttach({
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => {})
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
    const root = this.pageSessions.get(pageId)
    if (root === undefined) return []
    const found = [root]
    for (let index = 0; index < found.length; index++) {
      for (const [sessionId, parent] of this.parentBySession) {
        if (parent === found[index] && !found.includes(sessionId)) {
          found.push(sessionId)
        }
      }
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
  ): FrameTarget {
    const pageSessionId = this.pageSessions.get(pageId)
    if (pageSessionId === undefined) {
      throw new Error(`Page ${pageId} has no attached session`)
    }
    if (frameId === undefined) {
      return { session: this.cdp.session(pageSessionId), axParams: {} }
    }
    const oopif = this.oopifSessions.get(frameId)
    if (oopif) {
      return {
        session: this.cdp.session(oopif),
        axParams: {},
        frameSession: oopif,
      }
    }
    return { session: this.cdp.session(pageSessionId), axParams: { frameId } }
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
    this.oopifSessions.set(params.targetInfo.targetId, params.sessionId)
    if (parent) this.parentBySession.set(params.sessionId, parent)
    const source = parent && this.firstScripts.get(parent)
    if (source) {
      // Sent in this order without waiting for replies: a held frame may
      // answer only once it runs.
      session.Page.enable().catch(() => {})
      session.Page.addScriptToEvaluateOnNewDocument({ source }).catch(() => {})
      this.holdFrames(params.sessionId, source).catch(() => {})
    }
    if (params.waitingForDebugger) {
      await session.Runtime.runIfWaitingForDebugger().catch(() => {})
    }
    await session.DOM.enable().catch(() => {})
    await session.Accessibility.enable().catch(() => {})
  }

  private onDetached(params: DetachedParams): void {
    this.firstScripts.delete(params.sessionId)
    this.parentBySession.delete(params.sessionId)
    for (const [frameId, sessionId] of this.oopifSessions) {
      if (sessionId === params.sessionId) this.oopifSessions.delete(frameId)
    }
  }
}
