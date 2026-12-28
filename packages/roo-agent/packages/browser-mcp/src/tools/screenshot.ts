import { type PageClip, pageZoom } from '@roo/browser-core/core/page-clip'
import type {
  ScreenshotCaptureOptions,
  ScreenshotCaptureResult,
} from '@roo/browser-core/core/screenshot'
import { runExclusiveScreenshotCapture } from '@roo/browser-core/core/screenshot-queue'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { readImageDimensions } from '../documents/image'
import { defineTool, errorResult } from './framework'
import { pagePixelsNote } from './page-pixels-note'

const DEFAULT_SCREENSHOT_FORMAT = 'jpeg'
const DEFAULT_SCREENSHOT_QUALITY = 80
const screenshotFormat = z.enum(['jpeg', 'png', 'webp'])
const screenshotSize = z
  .object({
    width: z.number().int().positive().max(4096).optional(),
    height: z.number().int().positive().max(4096).optional(),
  })
  .strict()

const DEFAULT_REGION_SCALE = 2
const MAX_REGION_OUTPUT_CSS_PX = 4096
const screenshotRegion = z
  .object({
    x: z.number().min(0),
    y: z.number().min(0),
    width: z.number().positive().max(4096),
    height: z.number().positive().max(4096),
    scale: z.number().min(0.1).max(4).optional(),
  })
  .strict()

type ScreenshotFormat = z.infer<typeof screenshotFormat>
type ScreenshotSize = z.infer<typeof screenshotSize>
type ScreenshotRegion = z.infer<typeof screenshotRegion>

function screenshotQuality(format: ScreenshotFormat, quality?: number) {
  if (format !== 'jpeg') return undefined
  return quality ?? DEFAULT_SCREENSHOT_QUALITY
}

/**
 * How long a plain viewport screenshot waits for the page's layout metrics.
 * Page.getLayoutMetrics needs the renderer's main thread, which a navigation
 * waiting on a silent server holds, while Page.captureScreenshot still
 * answers from the compositor. Past this probe the capture goes ahead without
 * a clip (the current viewport, unscaled) instead of waiting on the page.
 */
export const screenshotTiming = { layoutProbeMs: 3_000 }

/** Layout metrics, or undefined when the page does not answer in time. */
async function layoutMetricsWithin(
  session: ProtocolApi,
  ms: number,
): Promise<
  Awaited<ReturnType<ProtocolApi['Page']['getLayoutMetrics']>> | undefined
> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const metrics = session.Page.getLayoutMetrics()
  metrics.catch(() => {})
  try {
    return await Promise.race([
      metrics,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Builds a viewport clip that fits the capture within the requested target
 * size; undefined when the page does not report its layout in time (see
 * screenshotTiming).
 */
async function buildScreenshotClip(
  session: ProtocolApi,
  target?: ScreenshotSize,
): Promise<PageClip | undefined> {
  // In the capture queue: a running capture changes the tab's size.
  const metrics = await runExclusiveScreenshotCapture(session, () =>
    layoutMetricsWithin(session, screenshotTiming.layoutProbeMs),
  )
  if (!metrics) return undefined
  const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
  const zoom = pageZoom(metrics)
  // Capture the user's CSS viewport without resizing the page. No default cap
  // means scale 1 preserves native device density (2x on Retina).
  const scale = Math.min(
    1,
    target?.width !== undefined && viewport.clientWidth > 0
      ? target.width / (viewport.clientWidth * zoom)
      : 1,
    target?.height !== undefined && viewport.clientHeight > 0
      ? target.height / (viewport.clientHeight * zoom)
      : 1,
  )

  return {
    x: viewport.pageX,
    y: viewport.pageY,
    width: viewport.clientWidth,
    height: viewport.clientHeight,
    scale,
    ...(zoom !== 1 && { zoom }),
  }
}

/**
 * Clip for a zoomed region given in viewport CSS px: clamped to the visible
 * viewport, magnified by `scale` (default 2) but capped so the output stays
 * within MAX_REGION_OUTPUT_CSS_PX per side before device pixel density.
 */
export async function buildRegionClip(
  session: ProtocolApi,
  region: ScreenshotRegion,
): Promise<PageClip | string> {
  // In the capture queue: a running capture changes the tab's size.
  const metrics = await runExclusiveScreenshotCapture(session, () =>
    session.Page.getLayoutMetrics(),
  )
  const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
  const zoom = pageZoom(metrics)
  const left = Math.max(0, region.x)
  const top = Math.max(0, region.y)
  const right = Math.min(viewport.clientWidth, region.x + region.width)
  const bottom = Math.min(viewport.clientHeight, region.y + region.height)
  if (right <= left || bottom <= top) {
    return `region ${region.x},${region.y} ${region.width}x${region.height} is outside the ${viewport.clientWidth}x${viewport.clientHeight} viewport; scroll it into view first.`
  }
  const width = right - left
  const height = bottom - top
  const scale = Math.min(
    region.scale ?? DEFAULT_REGION_SCALE,
    MAX_REGION_OUTPUT_CSS_PX / (width * zoom),
    MAX_REGION_OUTPUT_CSS_PX / (height * zoom),
  )
  return {
    x: viewport.pageX + left,
    y: viewport.pageY + top,
    width,
    height,
    scale,
    ...(zoom !== 1 && { zoom }),
  }
}

/** The text that says how to turn this picture's pixels into page pixels. */
function captureNote(
  region: ScreenshotRegion | undefined,
  clip: PageClip | undefined,
  { page }: ScreenshotCaptureResult,
  image: Uint8Array,
): string | undefined {
  const shown = page ?? clip
  const size = shown && readImageDimensions(image)
  if (!size) return undefined
  if (page) return pagePixelsNote(size, page, 'fullPage')
  return pagePixelsNote(size, shown, region ?? 'viewport')
}

/** Says which lazy-loaded pictures a full-page picture could not include. */
function lazyPicturesNote(count: number): string {
  return `${count} lazy-loaded picture(s) were not loaded when this full-page screenshot was taken, so their places may be blank. Scroll down to load them before taking the picture again.`
}

/** Tells the agent why small text in a very long page may be unreadable. */
function shrunkNote(
  shrunk: NonNullable<ScreenshotCaptureResult['shrunk']>,
): string {
  return `The page is ${shrunk.pageWidth}x${shrunk.pageHeight} CSS px, too long to capture at full size, so this image shows all of it at ${Math.floor(shrunk.scale * 100)}%. For small text, scroll there and take a normal screenshot or use region.`
}

export const screenshot = defineTool({
  name: 'screenshot',
  description:
    'Capture a screenshot of the page, returned inline. Defaults to JPEG quality 80 at the current CSS viewport, with native device pixel density; prefer snapshot for structure/actions. Pass region to zoom into part of the viewport.',
  input: z
    .object({
      page: z.number().int(),
      format: screenshotFormat.default(DEFAULT_SCREENSHOT_FORMAT),
      quality: z.number().int().min(0).max(100).optional(),
      size: screenshotSize
        .optional()
        .describe(
          'Max viewport size in CSS pixels, preserving aspect ratio without upscaling. No cap by default; omitted width or height is unconstrained. Ignored for fullPage.',
        ),
      fullPage: z.boolean().optional().describe('Capture beyond the viewport.'),
      annotate: z
        .boolean()
        .optional()
        .describe(
          'Overlay numbered refs from a fresh snapshot. Defaults false.',
        ),
      region: screenshotRegion
        .optional()
        .describe(
          'Zoom into part of the viewport to read small text or charts: x, y, width, height in CSS px from the top-left of the visible page, magnified by scale (default 2). Not with fullPage or annotate.',
        ),
    })
    .strict(),
  annotations: { title: 'Take screenshot', readOnlyHint: true },
  handler: async (args, ctx) => {
    const fullPage = args.fullPage ?? false
    if (args.region && (fullPage || args.annotate)) {
      return errorResult(
        'screenshot: region cannot be combined with fullPage or annotate.',
      )
    }
    const captureOptions: ScreenshotCaptureOptions = {
      format: args.format,
      fullPage,
      annotate: args.annotate ?? false,
    }
    const quality = screenshotQuality(args.format, args.quality)
    if (quality !== undefined) captureOptions.quality = quality
    if (args.region) {
      const { session } = await ctx.session.pages.getSession(args.page)
      const clip = await buildRegionClip(session, args.region)
      if (typeof clip === 'string') return errorResult(`screenshot: ${clip}`)
      captureOptions.clip = clip
    }
    let layoutUnknown = false
    if (!args.region && !fullPage) {
      const { session } = await ctx.session.pages.getSession(args.page)
      const clip = await buildScreenshotClip(session, args.size)
      if (clip) captureOptions.clip = clip
      else layoutUnknown = true
    }

    const result = await ctx.session.screenshot(args.page, captureOptions)
    const bytes = Buffer.from(result.data, 'base64')
    const note = captureNote(args.region, captureOptions.clip, result, bytes)
    return {
      content: [
        { type: 'image', data: result.data, mimeType: result.mimeType },
        ...(layoutUnknown
          ? [
              {
                type: 'text' as const,
                text: `Page ${args.page} did not report its layout (it is loading or busy), so this is the plain viewport capture${args.size ? ' without the requested size' : ''}; it may still show the previous page.`,
              },
            ]
          : []),
        ...(result.shrunk
          ? [{ type: 'text' as const, text: shrunkNote(result.shrunk) }]
          : []),
        ...(result.unloadedLazyImages
          ? [
              {
                type: 'text' as const,
                text: lazyPicturesNote(result.unloadedLazyImages),
              },
            ]
          : []),
        ...(note ? [{ type: 'text' as const, text: note }] : []),
      ],
      structuredContent: {
        page: args.page,
        format: args.format,
        bytes: bytes.length,
        ...(layoutUnknown && { layoutUnknown: true }),
        ...(result.shrunk && { shrunk: result.shrunk }),
        ...(result.unloadedLazyImages && {
          unloadedLazyImages: result.unloadedLazyImages,
        }),
        ...(result.annotations.length > 0 && {
          annotations: result.annotations,
        }),
        ...(args.region &&
          captureOptions.clip && {
            region: {
              x: args.region.x,
              y: args.region.y,
              width: captureOptions.clip.width,
              height: captureOptions.clip.height,
              scale: captureOptions.clip.scale,
            },
          }),
      },
    }
  },
})
