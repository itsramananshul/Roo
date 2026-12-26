import { describe, expect, it } from 'bun:test'
import {
  computer,
  computerInput,
  SCREENSHOT_LIMITS,
  screenshotScale,
  toKeyCombo,
  toViewport,
} from './computer'

describe('computer coordinates', () => {
  it('scales screenshots to the long-edge and area limits', () => {
    expect(screenshotScale({ width: 800, height: 600 })).toBe(1)
    const wide = screenshotScale({ width: 2560, height: 1440 })
    expect(Math.round(2560 * wide)).toBeLessThanOrEqual(
      SCREENSHOT_LIMITS.MAX_EDGE,
    )
    expect(2560 * wide * 1440 * wide).toBeLessThanOrEqual(
      SCREENSHOT_LIMITS.MAX_PIXELS + 1,
    )
    expect(screenshotScale({ width: 0, height: 0 })).toBe(1)
  })

  it('maps screenshot pixels back to CSS pixels', () => {
    expect(toViewport([640, 360], 0.5)).toEqual({ x: 1280, y: 720 })
  })
})

describe('computer on a scaled display', () => {
  /** Chrome multiplies a capture by the display scale, on top of clip.scale. */
  function pageAt(ratio: number, css: { width: number; height: number }) {
    const clicks: Array<{ x: number; y: number }> = []
    const session = {
      Page: {
        getLayoutMetrics: async () => ({
          visualViewport: { clientWidth: css.width * ratio },
          cssVisualViewport: {
            clientWidth: css.width,
            clientHeight: css.height,
            pageX: 0,
            pageY: 0,
          },
        }),
        captureScreenshot: async ({ clip }: { clip: Clip }) => {
          const png = Buffer.alloc(33)
          png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
          png.write('IHDR', 12, 'latin1')
          png.writeUInt32BE(Math.round(clip.width * clip.scale * ratio), 16)
          png.writeUInt32BE(Math.round(clip.height * clip.scale * ratio), 20)
          return { data: png.toString('base64') }
        },
      },
      Input: {
        dispatchMouseEvent: async (event: { x: number; y: number }) => {
          clicks.push({ x: event.x, y: event.y })
        },
      },
      Runtime: { evaluate: async () => ({ result: {} }) },
      Emulation: { setFocusEmulationEnabled: async () => {} },
    }
    const ctx = {
      session: {
        protocol: {},
        pages: { getSession: async () => ({ session }) },
      },
    }
    const run = (args: Record<string, unknown>) =>
      computer.handler({ page: 1, ...args } as never, ctx as never, {} as never)
    return { run, clicks }
  }
  type Clip = { width: number; height: number; scale: number }

  for (const ratio of [1, 1.25, 1.5, 2]) {
    it(`returns the size it states and clicks what it shows at ${ratio}x`, async () => {
      const page = pageAt(ratio, { width: 1200, height: 800 })
      const shot = (await page.run({ action: 'screenshot' })) as {
        content: Array<{ type: string; data?: string }>
        structuredContent: { width: number; height: number }
      }
      const data = shot.content.find((part) => part.type === 'image')?.data
      const png = Buffer.from(data ?? '', 'base64')
      const width = png.readUInt32BE(16)
      const height = png.readUInt32BE(20)
      expect(shot.structuredContent).toMatchObject({ width, height })
      expect(width).toBeLessThanOrEqual(SCREENSHOT_LIMITS.MAX_EDGE)

      await page.run({ action: 'click', coordinate: [width / 2, height / 2] })
      expect(page.clicks.at(-1)).toEqual({ x: 600, y: 400 })
    })
  }
})

describe('toKeyCombo', () => {
  it('accepts xdotool and OpenAI key names', () => {
    expect(toKeyCombo('ctrl+shift+t')).toBe('Control+Shift+t')
    expect(toKeyCombo('Return')).toBe('Enter')
    expect(toKeyCombo('Page_Down')).toBe('PageDown')
    expect(toKeyCombo(['CTRL', 'A'])).toBe('Control+a')
    expect(toKeyCombo(['ENTER'])).toBe('Enter')
    expect(toKeyCombo('super+Left')).toBe('Meta+ArrowLeft')
    expect(toKeyCombo('f5')).toBe('F5')
  })
})

describe('computer input', () => {
  it('validates actions and bounds', () => {
    expect(
      computerInput.safeParse({
        page: 1,
        action: 'click',
        coordinate: [10, 20],
      }).success,
    ).toBe(true)
    expect(
      computerInput.safeParse({ page: 1, action: 'teleport' }).success,
    ).toBe(false)
    expect(
      computerInput.safeParse({ page: 1, action: 'wait', duration: 999 })
        .success,
    ).toBe(false)
  })
})
