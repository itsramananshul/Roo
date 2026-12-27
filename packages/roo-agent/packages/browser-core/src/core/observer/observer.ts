import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { FrameId, SessionId } from '../connection'
import type { PageManager } from '../pages'
import { diffSnapshotObservations, type SnapshotDiff } from '../snapshot/diff'
import { type DocumentId, type RefEntry, RefMap } from '../snapshot/refs'
import { renderSnapshot } from '../snapshot/render'
import { fetchAxTree } from './ax-tree'
import { findCursorHits } from './cursor-augment'
import type { FrameRegistry } from './frames'
import { type ResolvedElement, resolveRefEntry, staleRefError } from './resolve'

const MAX_FRAME_DEPTH = 5
const MAX_STABLE_CAPTURE_ATTEMPTS = 3

export interface SnapshotResult {
  text: string
  refs: RefMap
  url: string
}

interface MainFrameState {
  url: string
  documentId?: DocumentId
  frameDocuments: Map<FrameId | undefined, DocumentId>
}

/** A loaded document: a reload gives a new id at the same address. */
export interface PageDocument {
  documentId: DocumentId
  url: string
}

interface CaptureResult extends SnapshotResult {
  scope?: PageDocument
}

interface FrameTreeNode {
  frame: {
    id: FrameId
    loaderId?: string
    url?: string
    urlFragment?: string
  }
  childFrames?: FrameTreeNode[]
}

/** Per-page snapshot, ref, and diff state for one Roo page id. */
export class Observer {
  private baseline?: { text: string; url: string }
  private refs = new RefMap()
  private refScope?: PageDocument

  constructor(
    private readonly pages: PageManager,
    private readonly frames: FrameRegistry,
    private readonly pageId: number,
  ) {}

  async snapshot(): Promise<SnapshotResult> {
    const result = await this.capture()
    this.commit(result)
    return result
  }

  async diff(): Promise<SnapshotDiff> {
    const before = this.baseline
    const result = await this.capture()
    this.commit(result)
    return diffSnapshotObservations(before, result)
  }

  get lastRefs(): RefMap {
    return this.refs
  }

  /** The document the refs of the last snapshot belong to, when known. */
  get lastDocument(): PageDocument | undefined {
    return this.refScope
  }

  /** The document the page shows right now, read from the page itself. */
  async currentDocument(): Promise<Partial<PageDocument>> {
    const { session } = await this.pages.getSession(this.pageId)
    const { documentId, url } = await this.readMainFrameState(session)
    return { documentId, ...(url !== 'unknown' && { url }) }
  }

  /** Resolve a ref from the last snapshot to a live element, routed to its frame's session. */
  async resolveRef(ref: string): Promise<ResolvedElement> {
    const entry = this.refs.get(ref)
    if (!entry) {
      throw new Error(`Unknown ref ${ref}; take a new snapshot.`)
    }
    await this.pages.getSession(this.pageId)
    const { session, frameSession, axParams } = this.frames.resolveFrameTarget(
      this.pageId,
      entry.frameId,
    )
    // Node ids only count within one process: with the frame gone, the same
    // number is some other element of the main page.
    if (frameSession !== entry.frameSession) throw staleRefError(entry)
    const element = await resolveRefEntry(session, entry)
    // They start over in another process too: on another site, the same number
    // is some other element. Looked up last, so that a page that moved on while
    // the element was resolved is noticed as well.
    if (!(await this.showsDocumentOf(entry, session))) {
      throw staleRefError(entry)
    }
    return { ...element, axParams }
  }

  /** Whether the ref's frame still shows the very document it was read from. */
  private async showsDocumentOf(
    entry: RefEntry,
    session: ProtocolApi,
  ): Promise<boolean> {
    if (entry.documentId === undefined) return false
    const documents = await this.readFrameDocuments(session).catch(
      () => undefined,
    )
    return documents?.get(entry.frameId) === entry.documentId
  }

  /**
   * CDP session that owns a frame of this page (main frame when undefined).
   * Lets callers batch DOM reads for many refs of one frame into a single
   * call instead of resolving each ref on its own.
   */
  async frameSession(frameId: FrameId | undefined): Promise<ProtocolApi> {
    await this.pages.getSession(this.pageId)
    return this.frames.resolveFrameTarget(this.pageId, frameId).session
  }

  /** Session of a frame that runs in its own process; undefined for any other. */
  ownFrameSession(frameId: FrameId): ProtocolApi | undefined {
    const target = this.frames.resolveFrameTarget(this.pageId, frameId)
    return target.frameSession ? target.session : undefined
  }

  /** Frame ids of this page's frames that run in their own process. */
  ownFrameIds(): FrameId[] {
    return this.frames.ownFrameIds(this.pageId)
  }

  /** Session with this id when it is currently attached to this page. */
  frameSessionById(sessionId: SessionId): ProtocolApi | undefined {
    return this.frames.sessionOfPage(this.pageId, sessionId)
  }

  private async capture(): Promise<CaptureResult> {
    const pageSession = await this.pages.getSession(this.pageId)
    for (let attempt = 0; attempt < MAX_STABLE_CAPTURE_ATTEMPTS; attempt++) {
      const before = await this.readMainFrameState(pageSession.session)
      const refs = this.refsForCapture(before)
      const text = await this.captureFrame(
        undefined,
        refs,
        0,
        new Set(),
        pageSession.session,
        before.frameDocuments,
        undefined,
        0,
      )
      const after = await this.readMainFrameState(pageSession.session)
      if (!knownMainFrameChanged(before, after)) {
        return { text, refs, url: after.url, scope: refScopeFrom(after) }
      }
    }
    throw new Error('Page document changed during snapshot capture; retry.')
  }

  /** Render a frame, then splice each child iframe's rendered tree under its `- iframe` line. */
  private async captureFrame(
    frameId: FrameId | undefined,
    refs: RefMap,
    baseDepth: number,
    visited: Set<FrameId>,
    rootSession: ProtocolApi,
    frameDocuments: Map<FrameId | undefined, DocumentId>,
    ownerSession: SessionId | undefined,
    frameDepth: number,
  ): Promise<string> {
    if (frameId !== undefined) {
      if (visited.has(frameId)) return ''
      visited.add(frameId)
    }

    const { session, sessionId, axParams, frameSession, sessionTopDocument } =
      this.frames.resolveFrameTarget(this.pageId, frameId, ownerSession)
    // The page's frame tree leaves out frames with their own process, so such a
    // frame's document comes from its own session.
    const documentSession = frameSession ? session : rootSession
    const documents = frameSession
      ? await this.readFrameDocuments(session).catch(() => new Map())
      : frameDocuments
    const nodes = await fetchAxTree(session, axParams)
    const cursorHits = await findCursorHits(
      session,
      sessionTopDocument ? undefined : frameId,
    ).catch(() => new Map<number, string[]>())
    const documentId = await this.stableDocumentIdForFrame(
      documentSession,
      frameId,
      documents,
    )
    const { text, iframes } = renderSnapshot(nodes, {
      refs,
      frameId,
      frameSession,
      documentId,
      baseDepth,
      cursorHits,
    })
    if (iframes.length === 0 || frameDepth >= MAX_FRAME_DEPTH) return text

    const lines = text.split('\n')
    // Splice bottom-up so earlier line indices stay valid as we insert.
    for (const stitch of [...iframes].reverse()) {
      const childFrameId = await resolveChildFrameId(
        session,
        stitch.backendNodeId,
      )
      if (!childFrameId) continue
      const childText = await this.captureFrame(
        childFrameId,
        refs,
        stitch.depth + 1,
        visited,
        rootSession,
        frameDocuments,
        sessionId,
        frameDepth + 1,
      ).catch(() => '')
      if (childText) lines.splice(stitch.lineIndex + 1, 0, childText)
    }
    return lines.join('\n')
  }

  private commit(result: CaptureResult): void {
    this.baseline = { text: result.text, url: result.url }
    this.refs = result.refs
    this.refScope = result.scope
  }

  private refsForCapture(state: MainFrameState): RefMap {
    if (shouldResetRefs(this.refScope, state)) return new RefMap()
    return this.refs.forkForSnapshot()
  }

  private async readMainFrameState(
    session: ProtocolApi,
  ): Promise<MainFrameState> {
    try {
      const result = await session.Page.getFrameTree()
      const tree = result.frameTree as FrameTreeNode
      return {
        url: frameUrl(tree.frame),
        documentId: frameDocumentId(tree.frame),
        frameDocuments: collectFrameDocuments(tree),
      }
    } catch {
      return {
        url: await this.readRegistryUrl(),
        frameDocuments: new Map(),
      }
    }
  }

  /** Reads the tab registry URL after frame-tree lookup has already failed. */
  private async readRegistryUrl(): Promise<string> {
    try {
      return (await this.pages.refresh(this.pageId))?.url ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }

  private async stableDocumentIdForFrame(
    session: ProtocolApi,
    frameId: FrameId | undefined,
    frameDocuments: Map<FrameId | undefined, DocumentId>,
  ): Promise<DocumentId | undefined> {
    const beforeDocumentId = frameDocuments.get(frameId)
    if (frameId === undefined || beforeDocumentId === undefined) {
      return beforeDocumentId
    }

    const latest = await this.readFrameDocuments(session).catch(() => undefined)
    const afterDocumentId = latest?.get(frameId)
    return afterDocumentId === beforeDocumentId ? beforeDocumentId : undefined
  }

  private async readFrameDocuments(
    session: ProtocolApi,
  ): Promise<Map<FrameId | undefined, DocumentId>> {
    const result = await session.Page.getFrameTree()
    return collectFrameDocuments(result.frameTree as FrameTreeNode)
  }
}

function knownUrlsDiffer(beforeUrl: string, afterUrl: string): boolean {
  return (
    beforeUrl !== 'unknown' && afterUrl !== 'unknown' && beforeUrl !== afterUrl
  )
}

function knownMainFrameChanged(
  before: MainFrameState,
  after: MainFrameState,
): boolean {
  // In a single document the address can change (history.replaceState), so
  // compare document ids when both are known and fall back to the address.
  if (before.documentId !== undefined && after.documentId !== undefined) {
    return before.documentId !== after.documentId
  }
  return knownUrlsDiffer(before.url, after.url)
}

function shouldResetRefs(
  current: PageDocument | undefined,
  next: MainFrameState,
): boolean {
  if (current === undefined || next.documentId === undefined) return true
  if (current.documentId !== next.documentId) return true
  return knownUrlsDiffer(current.url, next.url)
}

function refScopeFrom(state: MainFrameState): PageDocument | undefined {
  if (state.documentId === undefined) return undefined
  return { documentId: state.documentId, url: state.url }
}

function collectFrameDocuments(
  tree: FrameTreeNode,
): Map<FrameId | undefined, DocumentId> {
  const documents = new Map<FrameId | undefined, DocumentId>()

  function visit(node: FrameTreeNode, isRoot: boolean): void {
    const documentId = frameDocumentId(node.frame)
    if (documentId !== undefined) {
      documents.set(isRoot ? undefined : node.frame.id, documentId)
      documents.set(node.frame.id, documentId)
    }
    for (const child of node.childFrames ?? []) visit(child, false)
  }

  visit(tree, true)
  return documents
}

function frameDocumentId(
  frame: FrameTreeNode['frame'],
): DocumentId | undefined {
  if (frame.loaderId === undefined) return undefined
  return `${frame.id}:${frame.loaderId}`
}

function frameUrl(frame: FrameTreeNode['frame']): string {
  return frame.url ? `${frame.url}${frame.urlFragment ?? ''}` : 'unknown'
}

/** Resolve an iframe element to the frameId of its embedded document. */
async function resolveChildFrameId(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<FrameId | undefined> {
  try {
    const described = await session.DOM.describeNode({
      backendNodeId,
      depth: 1,
    })
    const node = described.node as {
      contentDocument?: { frameId?: string }
      frameId?: string
    }
    return node.contentDocument?.frameId ?? node.frameId
  } catch {
    return undefined
  }
}
