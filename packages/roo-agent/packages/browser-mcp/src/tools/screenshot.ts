import { type PageClip, pageZoom } from '@roo/browser-core/core/page-clip'
import type { ScreenshotCaptureOptions } from '@roo/browser-core/core/screenshot'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { type ImageDimensions, readImageDimensions } from '../documents/image'
import { defineTool, errorResult } from './framework'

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
  ms = screenshotTiming.layoutProbeMs,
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
  const metrics = await layoutMetricsWithin(session)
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
 * The whole page as it is before the picture. Chrome hides the scrollbar to
 * take it and can leave the page laid out wider, so the size cannot be read
 * afterwards. Undefined when the page does not report its layout in time.
 */
async function buildFullPageClip(
  browser: BrowserSession,
  page: number,
): Promise<PageClip | undefined> {
  const metrics = await readLayoutMetrics(browser, page)
  const content = metrics?.cssContentSize
  if (!content || !(content.width > 0 && content.height > 0)) return undefined
  const { width, height } = content
  const zoom = pageZoom(metrics)
  return { x: 0, y: 0, width, height, scale: 1, ...(zoom !== 1 && { zoom }) }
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
  const metrics = await session.Page.getLayoutMetrics()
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

/**
 * How to get from this picture to the page pixels `act` and `region` take.
 * Chrome multiplies every capture by the display scale (1.25 at 125%, 2 on
 * Retina), so a point read off the picture is otherwise a different point on
 * the page. Undefined when both are the same.
 */
function pagePixelsNote(
  size: ImageDimensions,
  area: { x: number; y: number; width: number; height: number },
  kind: 'viewport' | 'region' | 'fullPage',
): string | undefined {
  if (!(area.width > 0)) return undefined
  const factor = Number((size.width / area.width).toFixed(3))
  if (factor === 1 && area.x === 0 && area.y === 0) return undefined
  const intro = `This image is ${size.width}x${size.height} pixels`
  if (kind === 'region') {
    return `${intro}. For coordinates in act: x = ${area.x} + image x / ${factor}, y = ${area.y} + image y / ${factor}.`
  }
  const shown =
    kind === 'fullPage'
      ? 'the whole page (y counts from its top, not from the visible part)'
      : 'the visible page'
  return `${intro}; ${shown} is ${Math.round(area.width)}x${Math.round(area.height)}. For coordinates in act or region, divide image x and y by ${factor}.`
}

/** The page's layout metrics, or undefined when it cannot give them. */
export async function readLayoutMetrics(browser: BrowserSession, page: number) {
  try {
    const { session } = await browser.pages.getSession(page)
    return await layoutMetricsWithin(session)
  } catch {
    return undefined
  }
}

function captureNote(
  region: ScreenshotRegion | undefined,
  { clip, fullPage }: ScreenshotCaptureOptions,
  image: Uint8Array,
): string | undefined {
  const size = clip && readImageDimensions(image)
  if (!size) return undefined
  const { x = 0, y = 0 } = region ?? {}
  const { width, height } = clip
  const kind = fullPage ? 'fullPage' : region ? 'region' : 'viewport'
  return pagePixelsNote(size, { x, y, width, height }, kind)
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

    if (fullPage) {
      const clip = await buildFullPageClip(ctx.session, args.page)
      if (clip) captureOptions.clip = clip
    }

    const result = await ctx.session.screenshot(args.page, captureOptions)
    const bytes = Buffer.from(result.data, 'base64')
    const note = captureNote(args.region, captureOptions, bytes)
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
        ...(note ? [{ type: 'text' as const, text: note }] : []),
      ],
      structuredContent: {
        page: args.page,
        format: args.format,
        bytes: bytes.length,
        ...(layoutUnknown && { layoutUnknown: true }),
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
