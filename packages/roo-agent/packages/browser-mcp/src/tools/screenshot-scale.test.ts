import { describe, expect, it } from 'bun:test'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool, type ToolResult } from './framework'
import { screenshot } from './screenshot'
import { screenshot_marks } from './screenshot-marks'

const CSS = { width: 1200, height: 800 }

/** Chrome multiplies every capture by the display scale. */
function pageAt(ratio: number): BrowserSession {
  const pageSession = {
    Page: {
      getLayoutMetrics: async () => ({
        layoutViewport: { clientWidth: CSS.width * ratio },
        cssLayoutViewport: {
          pageX: 0,
          pageY: 0,
          clientWidth: CSS.width,
          clientHeight: CSS.height,
        },
        cssContentSize: { x: 0, y: 0, width: CSS.width, height: 3000 },
      }),
    },
  }
  return {
    screenshot: async (
      _page: number,
      options: {
        fullPage?: boolean
        clip?: { width: number; height: number; scale: number }
      },
    ) => {
      const { width, height, scale } = options.clip ?? {
        width: CSS.width,
        height: options.fullPage ? 3000 : CSS.height,
        scale: 1,
      }
      const png = Buffer.alloc(33)
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
      png.write('IHDR', 12, 'latin1')
      png.writeUInt32BE(Math.round(width * scale * ratio), 16)
      png.writeUInt32BE(Math.round(height * scale * ratio), 20)
      return {
        data: png.toString('base64'),
        mimeType: 'image/png',
        annotations: [],
      }
    },
    pages: {
      getSession: async () => ({ session: pageSession }),
      getInfo: () => undefined,
    },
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
