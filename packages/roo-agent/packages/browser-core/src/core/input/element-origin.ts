import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { FrameId } from '../connection'

const WORLD = 'rooElementOrigin'

/**
 * The origin ("https://example.com") of the document an element is in, "null"
 * for a sandboxed one. An embedded frame may belong to another site than the
 * page.
 */
export function elementOrigin(
  session: ProtocolApi,
  backendNodeId: number,
  frameId: FrameId | undefined,
): Promise<string> {
  return withElementOrigin(session, backendNodeId, frameId, (origin) => origin)
}

/**
 * Hands `use` the element's origin and a handle that stays with that very
 * document. Both come from a script world of Roo's own, where the page cannot
 * change the answer, and which the browser gives only elements of that frame.
 */
export async function withElementOrigin<T>(
  session: ProtocolApi,
  backendNodeId: number,
  frameId: FrameId | undefined,
  use: (origin: string, objectId: string) => T | Promise<T>,
): Promise<T> {
  const world = await session.Page.createIsolatedWorld({
    frameId: frameId ?? (await session.Page.getFrameTree()).frameTree.frame.id,
    worldName: WORLD,
  })
  const resolved = await session.DOM.resolveNode({
    backendNodeId,
    executionContextId: world.executionContextId,
  })
  const objectId = resolved.object.objectId
  if (!objectId) throw new Error('the element is gone; take a new snapshot.')
  try {
    const read = await session.Runtime.callFunctionOn({
      functionDeclaration:
        'function(){return this.ownerDocument.defaultView.origin}',
      objectId,
      returnByValue: true,
    })
    if (typeof read.result.value !== 'string') {
      throw new Error('the site of the element could not be read.')
    }
    return await use(read.result.value, objectId)
  } finally {
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
  }
}
