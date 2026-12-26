import { createHash } from 'node:crypto'
import type { AXNode } from './ax-types'
import { ROOT_ROLES } from './roles'

/** What a frame showed, and its nodes in reading order. */
export interface FrameContent {
  /** Digest of every node's role, name, value and link target, in order. */
  digest: string
  nodes: AXNode[]
}

/**
 * Reads a frame's accessibility tree as content. Two trees with the same digest
 * show the same things in the same places, so the node at one position in the
 * first is the one at that position in the second, even when the page replaced
 * every element in between. The root is left out: its name is the title, which
 * may count unread messages.
 */
export function frameContent(tree: AXNode[]): FrameContent {
  const byId = new Map(tree.map((node) => [node.nodeId, node]))
  const hash = createHash('sha256')
  const nodes: AXNode[] = []
  const visit = (id: string): void => {
    const node = byId.get(id)
    if (!node) return
    const role = node.role?.value
    if (role === 'InlineTextBox') return
    if (!node.ignored && !ROOT_ROLES.has(String(role))) {
      nodes.push(node)
      const url = node.properties?.find((each) => each.name === 'url')
      hash.update(
        `${JSON.stringify([role, node.name?.value, node.value?.value, url?.value.value])}\n`,
      )
    }
    for (const childId of node.childIds ?? []) visit(childId)
  }
  for (const id of entryNodeIds(tree)) visit(id)
  return { digest: hash.digest('hex'), nodes }
}

/** Where to begin the walk: document roots if present, else the first node. */
export function entryNodeIds(nodes: AXNode[]): string[] {
  const roots = nodes
    .filter((node) => ROOT_ROLES.has(String(node.role?.value)))
    .map((node) => node.nodeId)
  if (roots.length > 0) return roots
  return nodes[0] ? [nodes[0].nodeId] : []
}
