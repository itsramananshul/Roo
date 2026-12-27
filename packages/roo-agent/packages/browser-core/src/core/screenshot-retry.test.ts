import { afterEach, describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import {
  captureScreenshotWithAnnotations,
  type ScreenshotCaptureOptions,
} from './screenshot'
import {
  runExclusiveScreenshotCapture,
  screenshotCaptureTiming,
} from './screenshot-queue'

const savedGiveUpMs = screenshotCaptureTiming.giveUpMs

afterEach(() => {
  screenshotCaptureTiming.giveUpMs = savedGiveUpMs
})

const NORMAL = { view: '1280x800', scrollbars: 'shown' }

/**
 * A tab that, like Chromium, saves its size and scrollbars before each
 * capture, changes them for a clip, and puts back what that capture saved.
 */
function tab(capture: (count: number) => Promise<{ data: string }>) {
  let state = { ...NORMAL }
  let running = 0
  const seen = { captures: 0, atOnce: 0 }
  const session = {
    Page: {
      getLayoutMetrics: async () => ({
        contentSize: { width: 1280, height: 20_000 },
        cssContentSize: { width: 1280, height: 20_000 },
        visualViewport: { clientWidth: 1280 },
        cssVisualViewport: { clientWidth: 1280, zoom: 1 },
      }),
      captureScreenshot: async (params: { clip?: { height: number } }) => {
        seen.captures += 1
        running += 1
        seen.atOnce = Math.max(seen.atOnce, running)
        const saved = state
        if (params.clip) {
          state = { view: `1280x${params.clip.height}`, scrollbars: 'hidden' }
        }
        try {
          return await capture(seen.captures)
        } finally {
          state = saved
          running -= 1
        }
      },
    },
    Runtime: { evaluate: async () => ({ result: { value: 1 } }) },
  } as unknown as ProtocolApi
  const take = (options: ScreenshotCaptureOptions = {}) =>
    captureScreenshotWithAnnotations({
      pageSession: session,
      observer: {
        snapshot: async () => ({ refs: { byRef: new Map() } }),
      } as never,
      options: { format: 'jpeg', ...options },
    })
  return { session, take, seen, state: () => state }
}

const picture = { data: 'b2s=' }
const never = () => new Promise<{ data: string }>(() => {})
const region = { x: 0, y: 600, width: 1280, height: 400, scale: 1 }

describe('a screenshot of a slow page', () => {
  it('is taken once and leaves the tab as it was', async () => {
    const kinds: ScreenshotCaptureOptions[] = [
      { fullPage: true },
      { clip: region },
      { annotate: true, fullPage: true },
    ]
    await Promise.all(
      kinds.map(async (options) => {
        const kind = JSON.stringify(options)
        const page = tab(() => Bun.sleep(1_300).then(() => picture))
        expect((await page.take(options)).data, kind).toBe(picture.data)
        await Bun.sleep(1_000)
        expect(page.seen, kind).toEqual({ captures: 1, atOnce: 1 })
        expect(page.state(), kind).toEqual(NORMAL)
      }),
    )
  })

  it('waits for the pictures of other callers', async () => {
    const page = tab(() => Bun.sleep(30).then(() => picture))
    await Promise.all([
      page.take({ fullPage: true }),
      page.take({ annotate: true }),
      runExclusiveScreenshotCapture(page.session, () =>
        page.session.Page.captureScreenshot({ clip: region }),
      ),
    ])
    expect(page.seen).toEqual({ captures: 3, atOnce: 1 })
    expect(page.state()).toEqual(NORMAL)
  })
})

describe('a screenshot capture that fails', () => {
  it('is taken once more when the old page went away', async () => {
    const page = tab(async (count) => {
      if (count === 1) throw new Error('Execution context was destroyed')
      return picture
    })
    expect((await page.take()).data).toBe(picture.data)
    expect(page.seen).toEqual({ captures: 2, atOnce: 1 })
  })

  it('fails at once when the second one fails too', async () => {
    const page = tab(async () => {
      throw new Error('old page gone')
    })
    await expect(page.take()).rejects.toThrow('old page gone')
    expect(page.seen.captures).toBe(2)
  })
})

describe('a screenshot capture that gets no answer', () => {
  it('ends with a clear error and is not repeated', async () => {
    screenshotCaptureTiming.giveUpMs = 30
    const page = tab(never)
    await expect(page.take()).rejects.toThrow('did not answer the screenshot')
    await Bun.sleep(50)
    expect(page.seen.captures).toBe(1)
  })

  it('makes the next picture wait until it has ended', async () => {
    screenshotCaptureTiming.giveUpMs = 200
    const page = tab(async (count) => {
      if (count === 1) await Bun.sleep(300)
      return picture
    })
    await expect(page.take({ fullPage: true })).rejects.toThrow(
      'did not answer the screenshot',
    )
    expect((await page.take({ fullPage: true })).data).toBe(picture.data)
    expect(page.seen).toEqual({ captures: 2, atOnce: 1 })
    expect(page.state()).toEqual(NORMAL)
  })

  it('does not let the next picture wait for ever', async () => {
    screenshotCaptureTiming.giveUpMs = 30
    const page = tab(never)
    await expect(page.take()).rejects.toThrow('did not answer the screenshot')
    await expect(page.take()).rejects.toThrow('did not answer the screenshot')
    expect(page.seen.captures).toBe(1)
  })
})
