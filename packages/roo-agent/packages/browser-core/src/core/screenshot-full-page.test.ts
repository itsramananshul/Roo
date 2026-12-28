import { describe, expect, it } from 'bun:test'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { captureScreenshotWithAnnotations } from './screenshot'
import { fullPageTiming } from './screenshot-full-page'

interface Capture {
  captureBeyondViewport?: boolean
  clip?: { width: number; height: number; scale: number }
}

/**
 * A page of `width` x `height` CSS px with one button, reported the way
 * Chromium does: contentSize in device pixels, zoom apart from the density.
 */
function page(options: {
  width: number
  height: number
  zoom?: number
  density?: number
  /** The density of an emulated phone, when it is not the screen's. */
  emulated?: number
  button?: { x: number; y: number; width: number; height: number }
  busy?: boolean
  images?: object[]
  /** The page gets busy once its picture is taken. */
  busyAfterwards?: boolean
}) {
  const { width, height, zoom = 1, density = 1 } = options
  const pictureDensity = options.emulated ?? density
  const view = { width: 1000, height: 700 }
  const captures: Capture[] = []
  const session = {
    Page: {
      getLayoutMetrics: () =>
        options.busy
          ? new Promise(() => {})
          : Promise.resolve({
              contentSize: {
                x: 0,
                y: 0,
                width: width * zoom * density,
                height: height * zoom * density,
              },
              cssContentSize: { x: 0, y: 0, width, height },
              visualViewport: {
                clientWidth: view.width * density,
                clientHeight: view.height * density,
                scale: 1,
                zoom,
              },
              cssVisualViewport: {
                clientWidth: view.width / zoom,
                clientHeight: view.height / zoom,
                scale: 1,
                zoom,
              },
            }),
      captureScreenshot: async (params: Capture) => {
        captures.push(params)
        return { data: 'aGVsbG8=' }
      },
    },
    DOM: { resolveNode: async () => ({ object: { objectId: 'b' } }) },
    Runtime: {
      callFunctionOn: async () => ({ result: { value: options.button } }),
      evaluate: async ({ expression }: { expression: string }) => ({
        ...(options.busyAfterwards &&
          captures.length > 0 &&
          (await new Promise<object>(() => {}))),
        result: {
          value:
            expression === 'devicePixelRatio'
              ? pictureDensity * zoom
              : expression.includes("querySelectorAll('img')")
                ? new Function('document', `return ${expression}`)({
                    querySelectorAll: () => options.images ?? [],
                  })
                : { x: 0, y: 0 },
        },
      }),
      releaseObjectGroup: async () => {},
    },
  } as unknown as ProtocolApi
  const observer = {
    snapshot: async () => ({
      refs: { byRef: new Map([['e1', { ref: 'e1', role: 'button' }]]) },
    }),
    resolveRef: async () => ({ session, backendNodeId: 1 }),
  }
  const capture = (annotate = false) =>
    captureScreenshotWithAnnotations({
      pageSession: session,
      observer: observer as never,
      options: { fullPage: true, annotate },
    })
  /** Device pixels of the longest side of the picture that was asked for. */
  const longestSide = () => {
    const clip = captures[0].clip
    if (!clip) return undefined
    return Math.max(clip.width, clip.height) * clip.scale * pictureDensity
  }
  return { capture, captures, longestSide }
}

describe('full-page screenshots of long pages', () => {
  it('shrinks a page longer than a picture may be', async () => {
    const { capture, captures } = page({ width: 1200, height: 39_950 })
    const result = await capture()
    expect(captures[0]).toMatchObject({
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1200, height: 39_950, scale: 0.2 },
    })
    expect(result.shrunk).toEqual({
      pageWidth: 1200,
      pageHeight: 39_950,
      scale: 0.2,
    })
  })

  it('never asks for more than 8000 device pixels a side', async () => {
    for (const density of [1, 2]) {
      for (const zoom of [0.5, 0.8, 1, 1.1, 1.5]) {
        for (const height of [17_500, 30_000, 40_000]) {
          const { capture, longestSide } = page({
            width: 1200,
            height,
            zoom,
            density,
          })
          await capture()
          expect(longestSide()).toBeLessThanOrEqual(8_000)
          expect(longestSide()).toBeGreaterThan(7_900)
        }
      }
    }
  })

  it('counts the density of an emulated phone', async () => {
    for (const density of [1, 2]) {
      const { capture, captures, longestSide } = page({
        width: 393,
        height: 10_000,
        density,
        emulated: 3,
      })
      await capture()
      expect(captures[0].clip).toMatchObject({ width: 393, height: 10_000 })
      expect(longestSide()).toBeCloseTo(7_990)
    }
  })

  it('leaves a page that fits at its normal size', async () => {
    const { capture, captures } = page({ width: 1200, height: 7_000 })
    const result = await capture()
    expect(captures[0].clip).toBeUndefined()
    expect(result.shrunk).toBeUndefined()
  })

  it('still captures a page that does not report its size', async () => {
    const probe = fullPageTiming.layoutProbeMs
    fullPageTiming.layoutProbeMs = 5
    try {
      const { capture, captures } = page({ width: 0, height: 0, busy: true })
      await capture()
      expect(captures).toHaveLength(1)
      expect(captures[0].clip).toBeUndefined()
    } finally {
      fullPageTiming.layoutProbeMs = probe
    }
  })
})

describe('full-page screenshots of zoomed pages', () => {
  it('takes the whole page at 150% and at 50%', async () => {
    for (const density of [1, 2]) {
      const large = page({ width: 800, height: 2_000, zoom: 1.5, density })
      const result = await large.capture()
      expect(large.captures[0].clip).toMatchObject({
        width: 1_200,
        height: 3_000,
        scale: 1,
      })
      expect(result.shrunk).toBeUndefined()

      const small = page({ width: 2_400, height: 2_000, zoom: 0.5, density })
      await small.capture()
      expect(small.captures[0].clip).toMatchObject({
        width: 1_200,
        height: 1_000,
        scale: 1,
      })
    }
  })

  it('reports the boxes where the picture shows them', async () => {
    const button = { x: 50, y: 9_000, width: 200, height: 60 }
    const zoomed = page({ width: 800, height: 2_000, zoom: 1.5, button })
    expect((await zoomed.capture(true)).annotations[0].box).toEqual({
      x: 75,
      y: 13_500,
      width: 300,
      height: 90,
    })

    // 39950 CSS px at 80% are 31960 px, captured at a quarter of that.
    const long = page({ width: 1_300, height: 39_950, zoom: 0.8, button })
    expect((await long.capture(true)).annotations[0].box).toEqual({
      x: 10,
      y: 1_800,
      width: 40,
      height: 12,
    })
  })
})

it('counts only lazy pictures that leave a blank space', async () => {
  const image = (complete: boolean, boxes: number, loading = 'lazy') => ({
    complete,
    getAttribute: () => loading,
    getClientRects: () => ({ length: boxes }),
  })
  const blank = image(false, 1)
  const others = [image(true, 1), image(false, 0), image(false, 1, 'eager')]
  const unloaded = async (images: object[]) =>
    (await page({ width: 1000, height: 3000, images }).capture())
      .unloadedLazyImages
  expect(await unloaded([blank, ...others])).toBe(1)
  expect(await unloaded(others)).toBeUndefined()
})

it('returns the picture of a page that got too busy to count', async () => {
  const usual = fullPageTiming.layoutProbeMs
  fullPageTiming.layoutProbeMs = 20
  try {
    const { capture } = page({
      width: 1000,
      height: 3000,
      busyAfterwards: true,
    })
    expect((await capture()).data).toBe('aGVsbG8=')
  } finally {
    fullPageTiming.layoutProbeMs = usual
  }
}, 1_000)
