import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { nodeAtPlace } from '../snapshot/content'
import type { RefEntry, RefPlace } from '../snapshot/refs'
import { fetchAxTree, fetchMarkup } from './ax-tree'

export interface ResolvedElement {
  session: ProtocolApi
  backendNodeId: number
}

/**
 * Resolves a ref to a live element via two tiers: trust the cached backendNodeId, and when the
 * page took that node out, look for the one that replaced it. A page may have redrawn a list with
 * a row more or less, and then the "Delete" at the old position belongs to someone else. So the
 * replacement is only taken when it is certain (see content.ts); anything else needs a new
 * snapshot. Mutates `entry.backendNodeId` to refresh the cache on a re-query.
 */
export async function resolveRefEntry(
  session: ProtocolApi,
  entry: RefEntry,
  axParams: { frameId?: string } = {},
): Promise<ResolvedElement> {
  if (await isLive(session, entry.backendNodeId)) {
    return { session, backendNodeId: entry.backendNodeId }
  }

  const fresh =
    entry.place && (await findReplacement(session, entry.place, axParams))
  if (fresh === undefined) {
    throw new Error(
      `Stale ref ${entry.ref} (${entry.role} "${entry.name}"); take a new snapshot.`,
    )
  }
  entry.backendNodeId = fresh
  return { session, backendNodeId: fresh }
}

async function findReplacement(
  session: ProtocolApi,
  place: RefPlace,
  axParams: { frameId?: string },
): Promise<number | undefined> {
  // The markup last: if it is the old one, so was the tree just before it.
  const tree = await fetchAxTree(session, axParams)
  const markup = await fetchMarkup(session, axParams)
  return nodeAtPlace({ tree, markup }, place)?.backendDOMNodeId
}

/**
 * Whether the node is still in the page. One that a redraw took out keeps
 * resolving until the browser cleans it up: at no place on the page, so a click
 * on it was refused as covered by <html> with the same button right there.
 */
async function isLive(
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
