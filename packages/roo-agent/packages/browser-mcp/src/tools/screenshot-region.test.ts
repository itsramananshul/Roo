import { describe, expect, it } from 'bun:test'
import { runExclusiveScreenshotCapture } from '@roo/browser-core/core/screenshot-queue'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { executeTool } from './framework'
import { screenshot, screenshotTiming } from './screenshot'

function fakeBrowser() {
  const captures: unknown[] = []
  const browser = {
    screenshot: async (_page: number, options: { format?: string }) => {
      captures.push(options)
      return {
        data: 'aGVsbG8=',
        mimeType: `image/${options.format}`,
        annotations: [],
      }
    },
    pages: {
      getSession: async () => ({
        session: {
          Page: {
            getLayoutMetrics: async () => ({
              cssLayoutViewport: {
                pageX: 0,
                pageY: 300,
                clientWidth: 1000,
                clientHeight: 800,
              },
              layoutViewport: {
                pageX: 0,
                pageY: 300,
                clientWidth: 1000,
                clientHeight: 800,
              },
            }),
          },
        },
      }),
      getInfo: () => undefined,
    },
  } as unknown as BrowserSession
  return { browser, captures }
}

describe('a screenshot while another picture is being taken', () => {
  for (const [name, args] of [
    ['the page', {}],
    ['a region', { region: { x: 100, y: 50, width: 200, height: 100 } }],
  ] as const) {
    it(`measures ${name} once that picture is done`, async () => {
      let measured = 0
      const session = {
        Page: {
          getLayoutMetrics: async () => {
            measured += 1
            return {
              cssLayoutViewport: {
                pageX: 0,
                pageY: 0,
                clientWidth: 1000,
                clientHeight: 800,
              },
            }
          },
        },
      }
      const browser = {
        screenshot: fakeBrowser().browser.screenshot,
        pages: {
          getSession: async () => ({ session }),
          getInfo: () => undefined,
        },
      } as unknown as BrowserSession
      const other = Promise.withResolvers<void>()
      const running = runExclusiveScreenshotCapture(
        session as never,
        () => other.promise,
      )
      const shot = executeTool(
        screenshot,
        { page: 1, ...args },
        { session: browser },
      )
      await Bun.sleep(20)
      expect(measured).toBe(0)
      other.resolve()
      await Promise.all([running, shot])
      expect(measured).toBe(1)
    })
  }
})

describe('screenshot region zoom', () => {
  it('clips a viewport region in document coordinates at 2x by default', async () => {
    const { browser, captures } = fakeBrowser()
    const result = await executeTool(
      screenshot,
      { page: 1, region: { x: 100, y: 50, width: 200, height: 100 } },
      { session: browser },
    )
    expect(result.isError).toBeFalsy()
    expect(captures[0]).toMatchObject({
      fullPage: false,
      clip: { x: 100, y: 350, width: 200, height: 100, scale: 2 },
    })
    expect(result.structuredContent).toEqual({
      page: 1,
      format: 'jpeg',
      bytes: 5,
      region: { x: 100, y: 50, width: 200, height: 100, scale: 2 },
    })
  })

  it('clamps the region to the viewport', async () => {
    const { browser, captures } = fakeBrowser()
    await executeTool(
      screenshot,
      { page: 1, region: { x: 900, y: 0, width: 400, height: 800, scale: 4 } },
      { session: browser },
    )
    // Clamped to the 100 px left in the viewport; 800 px * 4 stays within 4096.
    expect(captures[0]).toMatchObject({
      clip: { x: 900, y: 300, width: 100, height: 800, scale: 4 },
    })
  })

  it('rejects regions outside the viewport and invalid combinations', async () => {
    const { browser } = fakeBrowser()
    const outside = await executeTool(
      screenshot,
      { page: 1, region: { x: 2000, y: 0, width: 10, height: 10 } },
      { session: browser },
    )
    expect(outside.isError).toBe(true)
    const combined = await executeTool(
      screenshot,
      {
        page: 1,
        fullPage: true,
        region: { x: 0, y: 0, width: 10, height: 10 },
      },
      { session: browser },
    )
    expect(combined.isError).toBe(true)
    const unknown = await executeTool(
      screenshot,
      { page: 1, region: { x: 0, y: 0, width: 10, height: 10, zoom: 2 } },
      { session: browser },
    )
    expect(unknown.isError).toBe(true)
  })

  it('keeps the plain screenshot contract unchanged', async () => {
    const { browser } = fakeBrowser()
    const result = await executeTool(
      screenshot,
      { page: 1 },
      { session: browser },
    )
    expect(result.structuredContent).toEqual({
      page: 1,
      format: 'jpeg',
      bytes: 5,
    })
  })

  it('captures the plain viewport when the page holds its layout metrics', async () => {
    // A navigation waiting on a silent server holds Page.getLayoutMetrics,
    // while the compositor still answers captureScreenshot.
    const { browser, captures } = fakeBrowser()
    const held = await browser.pages.getSession(1)
    Object.assign(held.session.Page, {
      getLayoutMetrics: () => new Promise(() => {}),
    })
    Object.assign(browser.pages, { getSession: async () => held })
    const saved = screenshotTiming.layoutProbeMs
    screenshotTiming.layoutProbeMs = 30
    try {
      const result = await Promise.race([
        executeTool(screenshot, { page: 1 }, { session: browser }),
        Bun.sleep(2_000).then(() => undefined),
      ])
      if (!result) throw new Error('the screenshot is still waiting')
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toMatchObject({ layoutUnknown: true })
      expect(captures).toEqual([
        { format: 'jpeg', fullPage: false, annotate: false, quality: 80 },
      ])
    } finally {
      screenshotTiming.layoutProbeMs = saved
    }
  })
})

describe('full-page screenshot of a very long page', () => {
  it('says that the picture is smaller than the page', async () => {
    const shrunk = { pageWidth: 1200, pageHeight: 40_000, scale: 0.19975 }
    const browser = {
      screenshot: async () => ({
        data: 'aGVsbG8=',
        mimeType: 'image/jpeg',
        annotations: [],
        shrunk,
      }),
      pages: { getInfo: () => undefined },
    } as unknown as BrowserSession
    const result = await executeTool(
      screenshot,
      { page: 1, fullPage: true },
      { session: browser },
    )
    expect(result.content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('1200x40000 CSS px'),
    })
    expect(result.structuredContent).toMatchObject({ shrunk })
  })
})
