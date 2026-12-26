import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/** An element and the session of the document it is in. */
export interface FocusedNode {
  session: ProtocolApi
  backendNodeId: number
}

/** The session that owns a frame from another site; undefined when unknown. */
export type FrameSession = (frameId: string) => Promise<ProtocolApi | undefined>

/** Frames and shadow roots inside each other; a real page has a handful. */
const MAX_DEPTH = 32

const ACTIVE_FN = 'function(){return this.activeElement}'

/**
 * The element that gets typed text, or null when nothing in the page has the
 * keyboard. Goes through frames, also from another site, and through shadow
 * roots, also closed ones, which a script in the page cannot do. Throws when
 * the way ends at a frame that cannot be looked into: the element with the
 * keyboard is then not known, and the frame around it must not pass for it.
 */
export async function focusedNode(
  pageSession: ProtocolApi,
  frameSession: FrameSession,
): Promise<FocusedNode | null> {
  let session = pageSession
  let objectId = await activeElement(session)
  let found: FocusedNode | null = null
  for (let depth = 0; objectId; depth++) {
    if (depth === MAX_DEPTH) throw new Error('Too many frames in each other.')
    const { node } = await session.DOM.describeNode({ objectId })
    found = { session, backendNodeId: node.backendNodeId }
    const isFrame = /^i?frame$/i.test(node.nodeName)
    const inner = isFrame
      ? node.contentDocument
      : node.shadowRoots?.find((root) => root.shadowRootType !== 'user-agent')
    if (inner) {
      objectId = await activeElement(session, inner.backendNodeId)
      continue
    }
    if (!isFrame) return found
    const child = node.frameId ? await frameSession(node.frameId) : undefined
    if (!child || child === session) {
      throw new Error('The frame that has the keyboard cannot be read.')
    }
    session = child
    objectId = await activeElement(session)
  }
  return found
}

/** The active element of a document or shadow root; the session's own document by default. */
async function activeElement(
  session: ProtocolApi,
  rootNodeId?: number,
): Promise<string | undefined> {
  if (rootNodeId === undefined) {
    const { result } = await session.Runtime.evaluate({
      expression: 'document.activeElement',
    })
    return result?.objectId
  }
  const { object } = await session.DOM.resolveNode({
    backendNodeId: rootNodeId,
  })
  if (!object?.objectId) throw new Error('The focused frame is gone.')
  const { result } = await session.Runtime.callFunctionOn({
    functionDeclaration: ACTIVE_FN,
    objectId: object.objectId,
  })
  return result?.objectId
}
