import { describe, expect, it } from 'bun:test'
import {
  captureScreenshotWithAnnotations,
  type ScreenshotCaptureOptions,
} from '@roo/browser-core/core/screenshot'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { executeTool, type ToolResult } from './framework'
import { screenshot } from './screenshot'
import { screenshot_marks } from './screenshot-marks'

const CSS = { width: 1200, height: 800 }

type Capture = {
  clip?: { width: number; height: number; scale: number }
  captureBeyondViewport?: boolean
}

/**
 * Chrome multiplies every capture by the display scale; a clip is measured
 * without the page's own zoom, a whole view shows it.
 */
function pageAt(
  display: number,
  zoom = 1,
  scrollbar = 0,
  lazyImages = 0,
): BrowserSession {
  let contentWidth = CSS.width - scrollbar
  const contentHeight = 3000
  const ratio = display * zoom
  const pageSession = {
    Page: {
      getLayoutMetrics: async () => ({
        contentSize: {
          width: contentWidth * ratio,
          height: contentHeight * ratio,
        },
        cssContentSize: { width: contentWidth, height: contentHeight },
        cssLayoutViewport: {
          pageX: 0,
          pageY: 0,
          clientWidth: CSS.width,
          clientHeight: CSS.height,
        },
        visualViewport: { clientWidth: CSS.width * ratio },
        cssVisualViewport: { clientWidth: CSS.width, zoom },
      }),
      captureScreenshot: async ({ clip, captureBeyondViewport }: Capture) => {
        // Without a clip Chrome takes a full page's size in page pixels.
        const { width, height, scale } = clip ?? {
          width: captureBeyondViewport ? contentWidth : CSS.width * zoom,
          height: captureBeyondViewport ? contentHeight : CSS.height * zoom,
          scale: 1,
        }
        // The picture hides the scrollbar, which leaves the page wider.
        if (captureBeyondViewport) contentWidth = CSS.width
        const png = Buffer.alloc(33)
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
        png.write('IHDR', 12, 'latin1')
        png.writeUInt32BE(Math.round(width * scale * display), 16)
        png.writeUInt32BE(Math.round(height * scale * display), 20)
        return { data: png.toString('base64') }
      },
    },
    Runtime: {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: {
          value: expression.includes('loading') ? { count: lazyImages } : ratio,
        },
      }),
    },
  } as unknown as ProtocolApi
  return {
    screenshot: (_page: number, options: ScreenshotCaptureOptions) =>
      captureScreenshotWithAnnotations({
        pageSession,
        observer: {
          snapshot: async () => ({ refs: { byRef: new Map() } }),
        } as never,
        options,
      }),
    pages: {
      getSession: async () => ({ session: pageSession }),
      getInfo: () => undefined,
    },
    observe: () => ({ lastDocument: undefined }),
  } as unknown as BrowserSession
}

function noteOf(result: ToolResult): string {
  return result.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n')
}

describe('screenshots whose pixels are not page pixels', () => {
  for (const ratio of [1.25, 1.5, 2]) {
    it(`says how to turn image pixels into page pixels at ${ratio}x`, async () => {
      const session = pageAt(ratio)
      const plain = await executeTool(screenshot, { page: 1 }, { session })
      expect(noteOf(plain)).toContain(
        `This image is ${1200 * ratio}x${800 * ratio} pixels`,
      )
      expect(noteOf(plain)).toContain(`divide image x and y by ${ratio}`)

      const full = await executeTool(
        screenshot,
        { page: 1, fullPage: true },
        { session },
      )
      expect(noteOf(full)).toContain(`divide image x and y by ${ratio}`)

      const marks = await executeTool(
        screenshot_marks,
        { page: 1 },
        { session },
      )
      expect(noteOf(marks)).toContain(`pass image_annotate scale=${ratio}`)
    })
  }

  it('counts the page zoom together with the display scale', async () => {
    const session = pageAt(1.5, 0.8)
    const plain = await executeTool(screenshot, { page: 1 }, { session })
    expect(noteOf(plain)).toContain('This image is 1440x960 pixels')
    expect(noteOf(plain)).toContain('divide image x and y by 1.2')
    const region = { x: 400, y: 200, width: 300, height: 200 }
    const zoomed = await executeTool(
      screenshot,
      { page: 1, region },
      { session },
    )
    expect(noteOf(zoomed)).toContain('x = 400 + image x / 2.4')
    const marks = await executeTool(screenshot_marks, { page: 1 }, { session })
    expect(noteOf(marks)).toContain('scale=1.2')
    // 1.25 x 0.8: page and image pixels are the same again.
    const same = await executeTool(
      screenshot,
      { page: 1 },
      { session: pageAt(1.25, 0.8) },
    )
    expect(noteOf(same)).toBe('')
  })

  it('describes a full-page picture as the page was before it', async () => {
    // Taking the picture hides the scrollbar, which leaves the page wider.
    const session = pageAt(1.25, 1, 15)
    for (const _ of ['first', 'second']) {
      const full = await executeTool(
        screenshot,
        { page: 1, fullPage: true },
        { session },
      )
      expect(noteOf(full)).toContain('divide image x and y by 1.25.')
    }
  })

  it('shows the whole of a zoomed page', async () => {
    const full = await executeTool(
      screenshot,
      { page: 1, fullPage: true },
      { session: pageAt(1, 1.5) },
    )
    expect(noteOf(full)).toContain('This image is 1800x4500 pixels')
    expect(noteOf(full)).toContain('the whole page')
    expect(noteOf(full)).toContain('is 1200x3000.')
    expect(noteOf(full)).toContain('divide image x and y by 1.5.')
  })

  it('says when lazy-loaded pictures were left blank in a full-page picture', async () => {
    const full = await executeTool(
      screenshot,
      { page: 1, fullPage: true },
      { session: pageAt(1, 1, 0, 3) },
    )
    expect(noteOf(full)).toContain('3 lazy-loaded picture(s)')
    expect(noteOf(full)).toContain('not loaded')
    expect(full.structuredContent).toMatchObject({ unloadedLazyImages: 3 })
    const clean = await executeTool(
      screenshot,
      { page: 1, fullPage: true },
      { session: pageAt(1) },
    )
    expect(noteOf(clean)).not.toContain('lazy-loaded')
    expect(clean.structuredContent).not.toHaveProperty('unloadedLazyImages')
  })

  it('stays exact at the end of a page too long for its full size', async () => {
    const browser = {
      ...pageAt(1),
      screenshot: async () => {
        const png = Buffer.alloc(33)
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
        png.write('IHDR', 12, 'latin1')
        png.writeUInt32BE(240, 16)
        png.writeUInt32BE(7990, 20)
        return {
          data: png.toString('base64'),
          mimeType: 'image/png',
          annotations: [],
          page: { width: 1200, height: 40_000 },
        }
      },
    } as unknown as BrowserSession
    const full = await executeTool(
      screenshot,
      { page: 1, fullPage: true },
      { session: browser },
    )
    const factor = Number(/divide .* by ([\d.]+)\./.exec(noteOf(full))?.[1])
    // 240 / 1200, the rounded width, would be 50 px off at the end.
    expect(Math.abs(7990 / factor - 40_000)).toBeLessThan(3)
  })

  it('adds nothing when image and page pixels are the same', async () => {
    const session = pageAt(1)
    const plain = await executeTool(screenshot, { page: 1 }, { session })
    expect(noteOf(plain)).toBe('')
    const marks = await executeTool(screenshot_marks, { page: 1 }, { session })
    expect(noteOf(marks)).not.toContain('scale=')
  })

  it('gives the way back from a shrunk or zoomed picture at any scale', async () => {
    const small = await executeTool(
      screenshot,
      { page: 1, size: { width: 600 } },
      { session: pageAt(1) },
    )
    expect(noteOf(small)).toContain('divide image x and y by 0.5')

    const region = { x: 400, y: 200, width: 300, height: 200 }
    const zoomed = await executeTool(
      screenshot,
      { page: 1, region },
      { session: pageAt(1.5) },
    )
    expect(noteOf(zoomed)).toContain(
      'x = 400 + image x / 3, y = 200 + image y / 3',
    )
  })
})
