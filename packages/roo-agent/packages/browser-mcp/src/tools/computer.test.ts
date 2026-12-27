import { describe, expect, it } from 'bun:test'
import { z } from 'zod/v4'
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
  /**
   * Chrome multiplies a capture by the display scale, on top of clip.scale,
   * and measures the clip without the page's own zoom.
   */
  function pageAt(
    display: number,
    css: { width: number; height: number },
    zoom = 1,
  ) {
    const ratio = display * zoom
    const clips: Clip[] = []
    const clicks: Array<{ x: number; y: number }> = []
    const events: Array<Record<string, unknown>> = []
    const session = {
      Page: {
        getLayoutMetrics: async () => ({
          visualViewport: { clientWidth: css.width * ratio },
          cssVisualViewport: {
            clientWidth: css.width,
            clientHeight: css.height,
            pageX: 0,
            pageY: 0,
            zoom,
          },
        }),
        captureScreenshot: async ({ clip }: { clip: Clip }) => {
          clips.push(clip)
          const png = Buffer.alloc(33)
          png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
          png.write('IHDR', 12, 'latin1')
          png.writeUInt32BE(Math.round(clip.width * clip.scale * display), 16)
          png.writeUInt32BE(Math.round(clip.height * clip.scale * display), 20)
          return { data: png.toString('base64') }
        },
      },
      Input: {
        dispatchMouseEvent: async (event: { x: number; y: number }) => {
          clicks.push({ x: event.x, y: event.y })
          events.push({ ...event })
        },
        dispatchKeyEvent: async (event: Record<string, unknown>) => {
          events.push({ ...event })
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
    return { run, clicks, clips, events }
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

  it('drags through every point of the path', async () => {
    const page = pageAt(1, { width: 1200, height: 800 })
    const path = [
      [100, 100],
      [300, 100],
      [300, 300],
    ]
    await page.run({ action: 'drag', path })
    const held = page.events.filter((event) => event.buttons === 1)
    expect(held).toContainEqual(expect.objectContaining({ x: 300, y: 100 }))
    // Never off the L-shaped path, as a straight line from start to end is.
    expect(held.every(({ x, y }) => y === 100 || x === 300)).toBe(true)
  })

  it('sends held modifier keys along with scroll and drag', async () => {
    const page = pageAt(1, { width: 1200, height: 800 })
    await page.run({
      action: 'scroll',
      coordinate: [50, 50],
      deltaY: 100,
      keys: 'ctrl',
    })
    const wheel = page.events.find((event) => event.type === 'mouseWheel')
    expect(wheel).toMatchObject({ modifiers: 2 })
    page.events.length = 0
    await page.run({
      action: 'drag',
      path: [
        [50, 50],
        [100, 100],
      ],
      keys: 'shift',
    })
    const mouse = page.events.filter(
      (event) =>
        typeof event.type === 'string' && event.type.startsWith('mouse'),
    )
    expect(mouse.length).toBeGreaterThan(0)
    expect(mouse.every((event) => event.modifiers === 8)).toBe(true)
  })

  it('reports the button mouse_down holds until mouse_up', async () => {
    for (const [button, buttons] of [
      ['left', 1],
      ['right', 2],
      ['middle', 4],
    ] as const) {
      const page = pageAt(1, { width: 1200, height: 800 })
      const coordinate = [50, 60]
      await page.run({ action: 'mouse_down', button, coordinate })
      expect(page.events.at(-1)).toMatchObject({ button, buttons })
      await page.run({ action: 'mouse_move', coordinate: [90, 60] })
      expect(page.events.at(-1)).toMatchObject({ button, buttons })
      await page.run({ action: 'mouse_up', button, coordinate: [90, 60] })
      expect(page.events.at(-1)).toMatchObject({ button, buttons: 0 })
      await page.run({ action: 'mouse_move', coordinate })
      expect(page.events.at(-1)?.buttons ?? 0).toBe(0)
    }
  })

  for (const [display, zoom] of [
    [1, 0.67],
    [1, 1.5],
    [1.25, 0.8],
    [1.5, 1.5],
    [2, 0.67],
  ] as const) {
    it(`shows the whole page and clicks right on a ${display}x display with the page at ${zoom}x`, async () => {
      const css = { width: 900, height: 600 }
      const page = pageAt(display, css, zoom)
      const shot = (await page.run({ action: 'screenshot' })) as {
        structuredContent: { width: number; height: number }
      }
      // The same picture size as without zoom, showing the whole page.
      expect(shot.structuredContent).toMatchObject(css)
      expect(page.clips[0]?.width).toBeCloseTo(css.width * zoom)
      await page.run({ action: 'click', coordinate: [450, 300] })
      expect(page.clicks.at(-1)).toEqual({ x: 450, y: 300 })
    })
  }
})

describe('computer hold_key', () => {
  function keysPage() {
    const events: Array<Record<string, unknown>> = []
    const session = {
      Input: {
        dispatchKeyEvent: async (event: Record<string, unknown>) => {
          events.push({ ...event })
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
      computer.handler(
        { page: 1, duration: 0, ...args } as never,
        ctx as never,
        {} as never,
      )
    return { events, run }
  }

  it('presses ordinary keys and the space bar, not only modifiers', async () => {
    const page = keysPage()
    await page.run({ action: 'hold_key', keys: 'w' })
    expect(page.events.map((e) => `${e.type}:${e.key}`)).toEqual([
      'keyDown:w',
      'keyUp:w',
    ])
    expect(page.events[0]).toMatchObject({
      code: 'KeyW',
      windowsVirtualKeyCode: 87,
    })
    page.events.length = 0
    await page.run({ action: 'hold_key', keys: 'space' })
    expect(page.events.map((e) => `${e.type}:${e.key}`)).toEqual([
      'keyDown: ',
      'keyUp: ',
    ])
    expect(page.events[0]).toMatchObject({
      code: 'Space',
      windowsVirtualKeyCode: 32,
    })
    page.events.length = 0
    await page.run({ action: 'hold_key', keys: 'shift' })
    expect(page.events.map((e) => `${e.type}:${e.key}`)).toEqual([
      'keyDown:Shift',
      'keyUp:Shift',
    ])
  })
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
  it('uses plain number arrays for coordinates and regions in its JSON schema', () => {
    const schema = JSON.stringify(z.toJSONSchema(computerInput))
    expect(schema).not.toContain('prefixItems')
    expect(schema).not.toContain('"items":false')
    const ok = (args: Record<string, unknown>) =>
      computerInput.safeParse({ page: 1, ...args }).success
    expect(ok({ action: 'click', coordinate: [10, 20] })).toBe(true)
    expect(ok({ action: 'click', coordinate: [10] })).toBe(false)
    expect(ok({ action: 'click', coordinate: [10, 20, 30] })).toBe(false)
    expect(ok({ action: 'zoom', region: [0, 0, 10, 10] })).toBe(true)
    expect(ok({ action: 'zoom', region: [0, 0, 10] })).toBe(false)
    expect(
      ok({
        action: 'drag',
        path: [
          [0, 0],
          [10, 10],
        ],
      }),
    ).toBe(true)
  })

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
