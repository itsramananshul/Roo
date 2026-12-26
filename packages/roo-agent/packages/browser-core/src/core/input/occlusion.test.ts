import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { findCoveringElement } from './occlusion'

/** A session whose hit-test returns `hitId` and whose cover check says `cover`. */
function session(
  hitId: number,
  cover: string | null,
  scroll = { pageX: 0, pageY: 0 },
) {
  const hitTests: Array<Record<string, unknown>> = []
  const api = {
    Page: { getLayoutMetrics: async () => ({ cssLayoutViewport: scroll }) },
    DOM: {
      getNodeForLocation: async (params: Record<string, unknown>) => {
        hitTests.push(params)
        return { backendNodeId: hitId }
      },
      resolveNode: async ({ backendNodeId }: { backendNodeId: number }) => ({
        object: { objectId: `obj-${backendNodeId}` },
      }),
    },
    Runtime: {
      callFunctionOn: async () => ({ result: { value: cover } }),
    },
  }
  return { api: api as unknown as ProtocolApi, hitTests }
}

describe('findCoveringElement', () => {
  it('hit-tests like a real click, letting pointer-events: none through', async () => {
    // Roo's glow overlay fills the page with pointer-events: none. Counting it
    // as a hit refused every click while the agent worked.
    const { api, hitTests } = session(7, null)
    await findCoveringElement(api, 7, { x: 10.4, y: 20.6 })
    expect(hitTests).toEqual([
      {
        x: 10,
        y: 21,
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: false,
      },
    ])
  })

  it('looks under the pointer on a scrolled page', async () => {
    // The hit test counts from the top of the document, a click from the top
    // of the window.
    const { api, hitTests } = session(7, null, { pageX: 30, pageY: 600 })
    await findCoveringElement(api, 7, { x: 10.4, y: 20.6 })
    expect(hitTests[0]).toMatchObject({ x: 40, y: 621 })
  })

  it('is clear when the hit is the target itself', async () => {
    const { api } = session(7, 'should not be asked')
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toBeNull()
  })

  it('names a different element that would take the click', async () => {
    const { api } = session(9, '<div#banner> "cookie"')
    expect(await findCoveringElement(api, 7, { x: 1, y: 1 })).toBe(
      '<div#banner> "cookie"',
    )
  })
})
