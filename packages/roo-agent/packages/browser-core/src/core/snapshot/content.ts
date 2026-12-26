import { createHash } from 'node:crypto'
import type { AXNode } from './ax-types'
import type { RefPlace } from './refs'
import { ROOT_ROLES } from './roles'
import { formatStates } from './states'

/** A frame as it was read: its accessibility tree and its markup. */
export interface FrameContent {
  tree: AXNode[]
  /** Undefined when unknown; then nothing in the frame can be found again. */
  markup: string | undefined
}

/**
 * Where each node stands, for finding it again after the page redrew the same
 * content. A node is left out when another one has the same role and name:
 * nothing then says which of the two a new one replaces.
 */
export function placesOf(content: FrameContent): Map<AXNode, RefPlace> {
  if (content.markup === undefined) return new Map()
  const nodes = readingOrder(content.tree)
  const digest = digestOf(nodes, content.markup)
  const seen = new Map<string, number>()
  for (const node of nodes) {
    seen.set(identityOf(node), (seen.get(identityOf(node)) ?? 0) + 1)
  }
  return new Map(
    nodes.flatMap((node, index) =>
      seen.get(identityOf(node)) === 1
        ? [[node, { content: digest, index }] as const]
        : [],
    ),
  )
}

/** The node at `place`, if the frame still is exactly what it was. */
export function nodeAtPlace(
  content: FrameContent,
  place: RefPlace,
): AXNode | undefined {
  if (content.markup === undefined) return undefined
  const nodes = readingOrder(content.tree)
  if (digestOf(nodes, content.markup) !== place.content) return undefined
  return nodes[place.index]
}

/**
 * It takes both halves. The accessibility tree leaves out what may be the only
 * difference between two rows (a background picture, an image without a text, a
 * title or id), and the markup leaves out what was typed, ticked or selected.
 * So every state the snapshot prints counts.
 */
function digestOf(nodes: AXNode[], markup: string): string {
  const hash = createHash('sha256').update(markup)
  for (const node of nodes) {
    hash.update(
      `\n${JSON.stringify([node.role?.value, node.name?.value, node.value?.value, formatStates(node)])}`,
    )
  }
  return hash.digest('hex')
}

function identityOf(node: AXNode): string {
  return JSON.stringify([node.role?.value, node.name?.value])
}

function readingOrder(tree: AXNode[]): AXNode[] {
  const byId = new Map(tree.map((node) => [node.nodeId, node]))
  const nodes: AXNode[] = []
  const visit = (id: string): void => {
    const node = byId.get(id)
    // Text boxes follow the line breaks, so the window's width.
    if (!node || node.role?.value === 'InlineTextBox') return
    if (!node.ignored) nodes.push(node)
    for (const childId of node.childIds ?? []) visit(childId)
  }
  for (const id of entryNodeIds(tree)) visit(id)
  return nodes
}

/** Where to begin the walk: document roots if present, else the first node. */
export function entryNodeIds(nodes: AXNode[]): string[] {
  const roots = nodes
    .filter((node) => ROOT_ROLES.has(String(node.role?.value)))
    .map((node) => node.nodeId)
  if (roots.length > 0) return roots
  return nodes[0] ? [nodes[0].nodeId] : []
}
