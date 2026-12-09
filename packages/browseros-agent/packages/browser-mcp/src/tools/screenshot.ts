import type { ScreenshotCaptureOptions } from '@browseros/browser-core/core/screenshot'
import type { Viewport } from '@browseros/cdp-protocol/domains/page'
import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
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

/** Builds a viewport clip that fits the capture within the requested target size. */
async function buildScreenshotClip(
  session: ProtocolApi,
  target?: ScreenshotSize,
): Promise<Viewport> {
  const metrics = await session.Page.getLayoutMetrics()
  const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
  // Capture the user's CSS viewport without resizing the page. No default cap
  // means scale 1 preserves native device density (2x on Retina).
  const scale = Math.min(
    1,
    target?.width !== undefined && viewport.clientWidth > 0
      ? target.width / viewport.clientWidth
      : 1,
    target?.height !== undefined && viewport.clientHeight > 0
      ? target.height / viewport.clientHeight
      : 1,
  )

  return {
    x: viewport.pageX,
    y: viewport.pageY,
    width: viewport.clientWidth,
    height: viewport.clientHeight,
    scale,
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
): Promise<Viewport | string> {
  const metrics = await session.Page.getLayoutMetrics()
  const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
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
    MAX_REGION_OUTPUT_CSS_PX / width,
    MAX_REGION_OUTPUT_CSS_PX / height,
  )
  return {
    x: viewport.pageX + left,
    y: viewport.pageY + top,
    width,
    height,
    scale,
  }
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
          'Zoom into part of the viewport to read small text or charts: x, y, width, height in CSS px from the top-left of the visible page (as in a normal screenshot), magnified by scale (default 2). Not with fullPage or annotate.',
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
    } else if (!fullPage) {
      const { session } = await ctx.session.pages.getSession(args.page)
      captureOptions.clip = await buildScreenshotClip(session, args.size)
    }

    const result = await ctx.session.screenshot(args.page, captureOptions)
    return {
      content: [
        { type: 'image', data: result.data, mimeType: result.mimeType },
      ],
      structuredContent: {
        page: args.page,
        format: args.format,
        bytes: Buffer.from(result.data, 'base64').length,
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
