import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { focusedNode } from './focused-node'

interface FakeNode {
  id: number
  nodeName: string
  frameId?: string
  /** Its shadow root, or the document of its frame, and what is active in it. */
  shadow?: { id: number; type: string; active?: FakeNode }
  document?: { id: number; active?: FakeNode }
}

/** One document; `active` has the keyboard in it. */
function documentWith(active: FakeNode | undefined): ProtocolApi {
  const nodes = new Map<string, FakeNode>()
  const roots = new Map<string, FakeNode | undefined>()
  const handle = (node: FakeNode | undefined) => {
    if (!node) return { result: {} }
    nodes.set(`n${node.id}`, node)
    if (node.shadow) roots.set(`r${node.shadow.id}`, node.shadow.active)
    if (node.document) roots.set(`r${node.document.id}`, node.document.active)
    return { result: { objectId: `n${node.id}` } }
  }
  return {
    Runtime: {
      evaluate: async () => handle(active),
      callFunctionOn: async ({ objectId }: { objectId: string }) =>
        handle(roots.get(objectId)),
    },
    DOM: {
      describeNode: async ({ objectId }: { objectId: string }) => {
        const node = nodes.get(objectId) as FakeNode
        return {
          node: {
            backendNodeId: node.id,
            nodeName: node.nodeName,
            frameId: node.frameId,
            ...(node.shadow && {
              shadowRoots: [
                {
                  backendNodeId: node.shadow.id,
                  shadowRootType: node.shadow.type,
                },
              ],
            }),
            ...(node.document && {
              contentDocument: { backendNodeId: node.document.id },
            }),
          },
        }
      },
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
        object: { objectId: `r${backendNodeId}` },
      }),
    },
  } as unknown as ProtocolApi
}

const input: FakeNode = {
  id: 7,
  nodeName: 'INPUT',
  shadow: { id: 8, type: 'user-agent' },
}
const noFrames = async () => undefined

describe('focusedNode', () => {
  it('finds the field in the page', async () => {
    const page = documentWith(input)
    expect(await focusedNode(page, noFrames)).toEqual({
      session: page,
      backendNodeId: 7,
    })
    expect(await focusedNode(documentWith(undefined), noFrames)).toBeNull()
  })

  it('goes through closed shadow roots and frames of the same site', async () => {
    const page = documentWith({
      id: 1,
      nodeName: 'IFRAME',
      document: {
        id: 2,
        active: {
          id: 3,
          nodeName: 'LOGIN-BOX',
          shadow: { id: 4, type: 'closed', active: input },
        },
      },
    })
    expect((await focusedNode(page, noFrames))?.backendNodeId).toBe(7)
  })

  it('goes into a frame from another site', async () => {
    const page = documentWith({ id: 1, nodeName: 'IFRAME', frameId: 'F' })
    const frame = documentWith(input)
    expect(
      await focusedNode(page, async (id) => (id === 'F' ? frame : undefined)),
    ).toEqual({ session: frame, backendNodeId: 7 })
  })

  it('does not take the frame for the field when it cannot look inside', async () => {
    const page = documentWith({ id: 1, nodeName: 'IFRAME', frameId: 'F' })
    await expect(focusedNode(page, noFrames)).rejects.toThrow('cannot be read')
    await expect(focusedNode(page, async () => page)).rejects.toThrow(
      'cannot be read',
    )
  })
})
