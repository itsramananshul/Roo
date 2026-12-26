import { describe, expect, it } from 'bun:test'
import type { Observer } from './observer/observer'
import { chromeClip, pageZoom } from './page-clip'
import { captureScreenshotWithAnnotations } from './screenshot'

describe('page clips', () => {
  it('reach Chrome with the page zoom taken into account', async () => {
    const sent: unknown[] = []
    const pageSession = {
      Page: {
        captureScreenshot: async ({ clip }: { clip: unknown }) => {
          sent.push(clip)
          return { data: '' }
        },
      },
    } as never
    const clip = { x: 10, y: 20, width: 200, height: 100, scale: 1 }
    for (const zoom of [undefined, 1.5]) {
      await captureScreenshotWithAnnotations({
        pageSession,
        observer: {} as Observer,
        options: { clip: { ...clip, zoom } },
      })
    }
    expect(sent).toEqual([
      clip,
      { x: 15, y: 30, width: 300, height: 150, scale: 1 },
    ])
  })

  it('take the zoom from the page, or none when it is not reported', () => {
    expect(chromeClip({ x: 1, y: 1, width: 1, height: 1, scale: 2 }).x).toBe(1)
    expect(pageZoom({ cssVisualViewport: { zoom: 0.8 } } as never)).toBe(0.8)
    expect(pageZoom({} as never)).toBe(1)
  })
})
