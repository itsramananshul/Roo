import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { RefEntry } from '../snapshot/refs'

export interface ResolvedElement {
  session: ProtocolApi
  backendNodeId: number
  /** Frame parameter for this element's session (a frame in another target). */
  axParams?: { frameId?: string }
}

/**
 * Resolves a ref to its element, as long as the page still holds that very one.
 * An element the page drew anew is refused, however equal it looks: what a
 * "Delete" button deletes may hang on a choice that shows nowhere we can read,
 * such as a hidden radio button, an animated colour or how far a list is scrolled.
 */
export async function resolveRefEntry(
  session: ProtocolApi,
  entry: RefEntry,
): Promise<ResolvedElement> {
  if (await isInPage(session, entry.backendNodeId)) {
    return { session, backendNodeId: entry.backendNodeId }
  }
  throw staleRefError(entry)
}

export function staleRefError(entry: RefEntry): Error {
  return new Error(
    `Stale ref ${entry.ref} (${entry.role} "${entry.name}"); take a new snapshot.`,
  )
}

/**
 * Whether the node is still in the page. One that a redraw took out keeps
 * resolving until the browser cleans it up.
 */
async function isInPage(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<boolean> {
  try {
    const resolved = await session.DOM.resolveNode({ backendNodeId })
    const objectId = resolved.object?.objectId
    if (!objectId) return false
    const attached = await session.Runtime.callFunctionOn({
      functionDeclaration: 'function(){return this.isConnected}',
      objectId,
      returnByValue: true,
    }).catch(() => undefined)
    await session.Runtime.releaseObject({ objectId }).catch(() => {})
    return attached?.result?.value !== false
  } catch {
    return false
  }
}
