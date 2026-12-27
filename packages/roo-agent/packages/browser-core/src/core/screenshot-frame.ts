import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

interface FrameTreeNode {
  frame: { id: string }
  childFrames?: FrameTreeNode[]
}

/** Depths of every frame in the page's frame tree, the main frame at 0. */
export async function frameDepths(
  pageSession: ProtocolApi,
): Promise<Map<string, number>> {
  const result = await pageSession.Page.getFrameTree()
  const depths = new Map<string, number>()
  function visit(node: FrameTreeNode, depth: number): void {
    depths.set(node.frame.id, depth)
    for (const child of node.childFrames ?? []) visit(child, depth + 1)
  }
  visit(result.frameTree as FrameTreeNode, 0)
  return depths
}

/** Finds a frame's depth in the page tree so annotation projection only handles safe frame cases. */
export async function frameDepth(
  pageSession: ProtocolApi,
  frameId: string,
): Promise<number | undefined> {
  return (await frameDepths(pageSession)).get(frameId)
}
