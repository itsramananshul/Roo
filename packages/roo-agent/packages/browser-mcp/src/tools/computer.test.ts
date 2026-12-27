import { describe, expect, it } from 'bun:test'
import {
  runExclusiveScreenshotCapture,
  screenshotCaptureTiming,
} from '@roo/browser-core/core/screenshot-queue'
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
    picture = display,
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
          png.writeUInt32BE(Math.round(clip.width * clip.scale * picture), 16)
          png.writeUInt32BE(Math.round(clip.height * clip.scale * picture), 20)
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
      Runtime: {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: {
            ...(expression === 'devicePixelRatio' && {
              value: picture * zoom,
            }),
          },
        }),
      },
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
    return { run, clicks, clips, events, session }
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

  it('measures and takes its picture after the one another tool is taking', async () => {
    const page = pageAt(1, { width: 1200, height: 800 })
    // A running capture changes the size of the tab until it has ended.
    const { getLayoutMetrics } = page.session.Page
    page.session.Page.getLayoutMetrics = pageAt(1, {
      width: 300,
      height: 9000,
    }).session.Page.getLayoutMetrics
    const other = Promise.withResolvers<void>()
    const running = runExclusiveScreenshotCapture(
      page.session as never,
      async () => {
        await other.promise
        page.session.Page.getLayoutMetrics = getLayoutMetrics
      },
    )
    const shot = page.run({ action: 'screenshot' })
    await Bun.sleep(20)
    expect(page.clips).toHaveLength(0)
    other.resolve()
    await Promise.all([running, shot])
    expect(page.clips).toHaveLength(1)
    expect(page.clips[0]).toMatchObject({ width: 1200, height: 800 })
  })

  it('says so when the page does not answer the picture', async () => {
    const page = pageAt(1, { width: 1200, height: 800 })
    page.session.Page.captureScreenshot = () => new Promise(() => {})
    const { giveUpMs } = screenshotCaptureTiming
    screenshotCaptureTiming.giveUpMs = 30
    try {
      await expect(page.run({ action: 'screenshot' })).rejects.toThrow(
        'did not answer the screenshot',
      )
    } finally {
      screenshotCaptureTiming.giveUpMs = giveUpMs
    }
  })

  it('refuses clicks, scrolls and zooms outside the last screenshot', async () => {
    const page = pageAt(1, { width: 1200, height: 800 })
    await page.run({ action: 'screenshot' })
    const failed = async (args: Record<string, unknown>) => {
      const result = (await page.run(args)) as { isError?: boolean }
      expect([args, result.isError]).toEqual([args, true])
    }
    await failed({ action: 'click', coordinate: [5000, 5000] })
    await failed({ action: 'click', coordinate: [-50, 100] })
    await failed({
      action: 'scroll',
      coordinate: [5000, 5000],
      deltaY: 100,
    })
    await failed({ action: 'zoom', region: [3000, 3000, 3200, 3100] })
    expect(page.clicks).toEqual([])
  })

  it('shows the full picture on a Retina display when the emulated device has scale 1', async () => {
    const page = pageAt(2, { width: 1920, height: 1080 }, 1, 1)
    const shot = (await page.run({ action: 'screenshot' })) as {
      structuredContent: { width: number; height: number }
    }
    expect(shot.structuredContent).toMatchObject({ width: 1280, height: 720 })
    await page.run({ action: 'click', coordinate: [640, 360] })
    expect(page.clicks.at(-1)).toEqual({ x: 960, y: 540 })
  })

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

describe('computer on a pinch-zoomed page', () => {
  function pinchedPage() {
    let pinched = true
    const clicks: Array<{ x: number; y: number }> = []
    const png = () => {
      const bytes = Buffer.alloc(33)
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
      bytes.write('IHDR', 12, 'latin1')
      return bytes
    }
    const session = {
      Page: {
        getLayoutMetrics: async () =>
          pinched
            ? {
                cssVisualViewport: {
                  pageX: 337,
                  pageY: 187,
                  clientWidth: 787,
                  clientHeight: 511,
                  scale: 1.6,
                  zoom: 1,
                },
                visualViewport: { clientWidth: 787, clientHeight: 511 },
              }
            : {
                cssVisualViewport: {
                  pageX: 0,
                  pageY: 0,
                  clientWidth: 1260,
                  clientHeight: 819,
                  scale: 1,
                  zoom: 1,
                },
                visualViewport: { clientWidth: 1260, clientHeight: 819 },
              },
        captureScreenshot: async ({
          clip,
        }: {
          clip: { width: number; height: number; scale: number }
        }) => {
          pinched = false
          const image = png()
          image.writeUInt32BE(Math.round(clip.width * clip.scale), 16)
          image.writeUInt32BE(Math.round(clip.height * clip.scale), 20)
          return { data: image.toString('base64') }
        },
      },
      Emulation: {
        resetPageScaleFactor: async () => {
          pinched = false
        },
      },
      Input: {
        dispatchMouseEvent: async (event: { x: number; y: number }) => {
          clicks.push({ x: event.x, y: event.y })
        },
      },
      Runtime: { evaluate: async () => ({ result: { value: 1 } }) },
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

  it('shows the page the click coordinates match after the zoom is reset', async () => {
    const page = pinchedPage()
    const shot = (await page.run({ action: 'screenshot' })) as {
      structuredContent: { width: number; height: number }
    }
    expect(shot.structuredContent).toMatchObject({ width: 1260, height: 819 })
    await page.run({ action: 'click', coordinate: [915, 515] })
    expect(page.clicks.at(-1)).toEqual({ x: 915, y: 515 })
  })
})

describe('computer held keys and modifiers', () => {
  function page() {
    const events: Array<Record<string, unknown>> = []
    const session = {
      Page: {
        getLayoutMetrics: async () => ({
          visualViewport: { clientWidth: 1200 },
          cssVisualViewport: {
            clientWidth: 1200,
            clientHeight: 800,
            pageX: 0,
            pageY: 0,
            zoom: 1,
          },
        }),
      },
      Input: {
        dispatchMouseEvent: async (event: Record<string, unknown>) => {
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
    return { run, events }
  }

  it('presses the plus key with and without a modifier', async () => {
    const target = page()
    const combo = await target.run({ action: 'key', keys: 'ctrl++' })
    expect(combo?.content[0]).toMatchObject({ text: 'Pressed Control++.' })
    expect(target.events).toContainEqual(
      expect.objectContaining({
        type: 'keyDown',
        key: '+',
        code: 'Equal',
        windowsVirtualKeyCode: 187,
        modifiers: 2,
      }),
    )
    const alone = page()
    await alone.run({ action: 'key', keys: '+' })
    expect(alone.events).toContainEqual(
      expect.objectContaining({
        type: 'keyDown',
        key: '+',
        code: 'Equal',
        windowsVirtualKeyCode: 187,
        modifiers: 8,
        text: '+',
      }),
    )
  })

  it('presses the plus and minus keys by symbol or xdotool name', async () => {
    const target = page()
    await target.run({ action: 'key', keys: '+' })
    await target.run({ action: 'key', keys: 'minus' })
    await target.run({ action: 'key', keys: 'ctrl+plus' })
    const downs = target.events.filter((event) => event.type === 'keyDown')
    expect(downs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: '+' }),
        expect.objectContaining({ key: '-' }),
      ]),
    )
  })

  it('presses and releases a non-modifier key in hold_key', async () => {
    const target = page()
    await target.run({ action: 'hold_key', keys: 'w', duration: 0 })
    const keyEvents = target.events.filter(
      (event) => event.type === 'keyDown' || event.type === 'keyUp',
    )
    expect(keyEvents).toEqual([
      expect.objectContaining({
        type: 'keyDown',
        key: 'w',
        code: 'KeyW',
        windowsVirtualKeyCode: 87,
      }),
      expect.objectContaining({ type: 'keyUp', key: 'w', code: 'KeyW' }),
    ])
    const second = page()
    await second.run({ action: 'hold_key', keys: 'Right', duration: 0 })
    const right = second.events.filter(
      (event) => event.type === 'keyDown' || event.type === 'keyUp',
    )
    expect(right).toEqual([
      expect.objectContaining({
        type: 'keyDown',
        key: 'ArrowRight',
        code: 'ArrowRight',
        windowsVirtualKeyCode: 39,
      }),
      expect.objectContaining({ type: 'keyUp', key: 'ArrowRight' }),
    ])
  })

  it('gives held named keys their text and shifted symbols Shift', async () => {
    const space = page()
    await space.run({ action: 'hold_key', keys: 'space', duration: 0 })
    expect(
      space.events.find(
        (event) => event.type === 'keyDown' && event.key === 'Space',
      ),
    ).toEqual(
      expect.objectContaining({
        type: 'keyDown',
        key: 'Space',
        code: 'Space',
        windowsVirtualKeyCode: 32,
        text: ' ',
      }),
    )
    const enter = page()
    await enter.run({ action: 'hold_key', keys: 'Return', duration: 0 })
    expect(
      enter.events.find(
        (event) => event.type === 'keyDown' && event.key === 'Enter',
      ),
    ).toEqual(
      expect.objectContaining({
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: '\r',
      }),
    )
    const shifted = page()
    await shifted.run({ action: 'hold_key', keys: '?', duration: 0 })
    const question = shifted.events.filter(
      (event) => event.type === 'keyDown' || event.type === 'keyUp',
    )
    expect(question).toEqual([
      expect.objectContaining({
        type: 'keyDown',
        key: '?',
        code: 'Slash',
        modifiers: 8,
        text: '?',
      }),
      expect.objectContaining({ type: 'keyUp', key: '?', modifiers: 8 }),
    ])
  })

  it.skipIf(process.platform !== 'darwin')(
    'sends macOS editing commands for held combos',
    async () => {
      const target = page()
      await target.run({ action: 'hold_key', keys: 'cmd+a', duration: 0 })
      const main = target.events.find(
        (event) => event.type === 'keyDown' && event.key === 'a',
      )
      expect(main).toEqual(
        expect.objectContaining({ modifiers: 4, commands: ['selectAll'] }),
      )
    },
  )

  it('carries held modifiers on scroll and drag mouse events', async () => {
    const target = page()
    await target.run({
      action: 'scroll',
      coordinate: [10, 20],
      deltaX: 0,
      deltaY: 100,
      keys: 'ctrl',
    })
    const wheel = target.events.find((event) => event.type === 'mouseWheel')
    expect(wheel?.modifiers).toBe(2)
    const drag = page()
    await drag.run({
      action: 'drag',
      path: [
        [10, 10],
        [60, 60],
      ],
      keys: 'shift',
    })
    const dragEvents = drag.events.filter(
      (event) =>
        event.type === 'mousePressed' ||
        event.type === 'mouseMoved' ||
        event.type === 'mouseReleased',
    )
    expect(dragEvents.length).toBeGreaterThan(1)
    for (const event of dragEvents) expect(event.modifiers).toBe(8)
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
    expect(toKeyCombo('ctrl++')).toBe('Control++')
    expect(toKeyCombo('+')).toBe('+')
    expect(toKeyCombo(['ctrl', '+'])).toBe('Control++')
    expect(toKeyCombo('minus')).toBe('-')
    expect(toKeyCombo('plus')).toBe('+')
    expect(toKeyCombo('ctrl+plus')).toBe('Control++')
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
