import type { Viewport } from '@roo/cdp-protocol/domains/page'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { pageZoom, pictureScale } from './page-clip'

/**
 * Longest side, in device pixels, of a full-page capture. Two limits meet here:
 * Chromium paints the page into one GPU texture of at most 16384 px, and for a
 * page in a background tab, which is where agents work, a longer capture never
 * answers. And Claude refuses a picture longer than 8000 px, which then stays
 * in the chat and fails every later message too. The rest is for rounding.
 */
const MAX_CAPTURE_SIDE_PX = 7_990

/**
 * How long to wait for the page's size. A page whose main thread is busy does
 * not report it; the capture then goes ahead without a clip.
 */
export const fullPageTiming = { layoutProbeMs: 3_000 }

export interface FullPageClip {
  /** Undefined when Chromium's own full-page capture takes the whole page. */
  clip?: Viewport
  /** The page in CSS pixels, as it was before the capture. */
  page: { width: number; height: number }
  /** Image pixels, before screen density, that one CSS pixel takes. */
  cssScale: number
  /** Set when the page is captured smaller than it is on screen. */
  shrunk?: { pageWidth: number; pageHeight: number; scale: number }
}

/**
 * How to capture the whole page, or undefined when the page does not report
 * its size.
 *
 * A clip is measured in screen units: device pixels without the screen's
 * density, but with the page zoom. Chromium's own full-page capture takes the
 * CSS size instead, so on a zoomed page it cuts the page off or adds white.
 */
export async function fullPageClip(
  session: ProtocolApi,
): Promise<FullPageClip | undefined> {
  const page = await answerInTime(measure(session))
  if (!page) return undefined
  const { width, height, zoom, density, cssContentSize } = page
  const longest = Math.max(width, height) * density
  if (!(longest > 0 && longest < Infinity)) return undefined
  const scale = Math.min(1, MAX_CAPTURE_SIDE_PX / longest)
  return {
    ...((scale !== 1 || zoom !== 1) && {
      clip: { x: 0, y: 0, width, height, scale },
    }),
    page: { width: cssContentSize.width, height: cssContentSize.height },
    cssScale: pictureScale({ scale, zoom }),
    ...(scale < 1 && {
      shrunk: {
        pageWidth: cssContentSize.width,
        pageHeight: cssContentSize.height,
        scale,
      },
    }),
  }
}

/** The page in screen units, its zoom, and the density of its pictures. */
async function measure(session: ProtocolApi) {
  const metrics = await session.Page.getLayoutMetrics()
  const { contentSize, cssContentSize, visualViewport, cssVisualViewport } =
    metrics
  const zoom = pageZoom(metrics)
  // contentSize is in pixels of the real screen, also while a phone is
  // emulated. The picture then has the phone's density, which only
  // devicePixelRatio (density times zoom) tells.
  const screen =
    visualViewport.clientWidth / (cssVisualViewport.clientWidth * zoom)
  const { result } = await session.Runtime.evaluate({
    expression: 'devicePixelRatio',
    returnByValue: true,
  })
  return {
    width: contentSize.width / screen,
    height: contentSize.height / screen,
    zoom,
    density: Number(result?.value) / zoom,
    cssContentSize,
  }
}

/** The answer, or undefined when it fails or takes longer than the probe. */
export async function answerInTime<T>(
  answer: Promise<T>,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      answer.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(
          () => resolve(undefined),
          fullPageTiming.layoutProbeMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
