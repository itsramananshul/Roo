import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { AXNode } from '../snapshot/ax-types'

/** Fetches a session's full accessibility tree (main frame). Frame stitching layers on later. */
export async function fetchAxTree(
  session: ProtocolApi,
  params: { frameId?: string } = {},
): Promise<AXNode[]> {
  const result = await session.Accessibility.getFullAXTree(params)
  return (result.nodes as AXNode[] | undefined) ?? []
}

/**
 * The frame's markup, shadow roots included. Undefined when it cannot be read,
 * or when it does not tell what the frame shows: a canvas is drawn by script,
 * so two different pictures have the same markup.
 */
export async function fetchMarkup(
  session: ProtocolApi,
  params: { frameId?: string } = {},
): Promise<string | undefined> {
  try {
    const { node } = await session.Accessibility.getRootAXNode(params)
    const { outerHTML } = await session.DOM.getOuterHTML({
      backendNodeId: node.backendDOMNodeId,
      includeShadowDOM: true,
    })
    return /<canvas[\s>]/i.test(outerHTML) ? undefined : outerHTML
  } catch {
    return undefined
  }
}
