import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { chromeClip, pageZoom, pictureScale } from './page-clip'
import { captureScreenshotWithAnnotations } from './screenshot'

const clip = { x: 10, y: 20, width: 200, height: 100, scale: 1 }

describe('page clips', () => {
  it('reach Chrome with the page zoom taken into account', async () => {
    const sent: unknown[] = []
    const button = { x: 40, y: 20, width: 60, height: 30 }
    const pageSession = {
      Page: {
        captureScreenshot: async ({ clip }: { clip: unknown }) => {
          sent.push(clip)
          return { data: '' }
        },
      },
      DOM: { resolveNode: async () => ({ object: { objectId: 'b' } }) },
      Runtime: {
        callFunctionOn: async () => ({ result: { value: button } }),
        evaluate: async () => ({ result: {} }),
        releaseObjectGroup: async () => {},
      },
    } as unknown as ProtocolApi
    const observer = {
      snapshot: async () => ({
        refs: { byRef: new Map([['e1', { ref: 'e1', role: 'button' }]]) },
      }),
      resolveRef: async () => ({ session: pageSession, backendNodeId: 1 }),
    } as never
    const capture = (zoom?: number, annotate = false) =>
      captureScreenshotWithAnnotations({
        pageSession,
        observer,
        options: { annotate, clip: { ...clip, zoom } },
      })

    await capture()
    await capture(1.5)
    const { annotations } = await capture(1.5, true)
    const zoomed = { x: 15, y: 30, width: 300, height: 150, scale: 1 }
    expect(sent).toEqual([clip, zoomed, zoomed])
    // Boxes are where the picture shows them, as on a full page.
    expect(annotations[0]?.box).toEqual({ x: 60, y: 30, width: 90, height: 45 })
  })

  it('take the zoom from the page, or none when it is not reported', () => {
    expect(chromeClip({ ...clip, scale: 2 })).toEqual({ ...clip, scale: 2 })
    expect(pageZoom({ cssVisualViewport: { zoom: 0.8 } } as never)).toBe(0.8)
    expect(pageZoom({} as never)).toBe(1)
    expect(pictureScale({ scale: 0.5, zoom: 1.5 })).toBe(0.75)
    expect(pictureScale({ scale: 0.5 })).toBe(0.5)
  })
})
