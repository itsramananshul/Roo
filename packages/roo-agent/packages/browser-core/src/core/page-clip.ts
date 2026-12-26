import type {
  GetLayoutMetricsResult,
  Viewport,
} from '@roo/cdp-protocol/domains/page'

/**
 * A part of the page to capture, in page (CSS) pixels: the pixels that
 * getBoundingClientRect reports and that mouse events take.
 */
export interface PageClip extends Viewport {
  /** The page's own zoom (Ctrl +/-), when it is not 100%. */
  zoom?: number
}

/** The page's own zoom, 1.5 at 150%. The display's scale is not part of it. */
export function pageZoom(
  metrics: Pick<GetLayoutMetricsResult, 'cssVisualViewport'>,
): number {
  return metrics.cssVisualViewport?.zoom || 1
}

/**
 * The clip as Page.captureScreenshot takes it. Chrome measures it in pixels
 * that know the display's scale but not the page's zoom, so at 150% an
 * unconverted clip shows two thirds of what was asked for. The picture has
 * `scale` x zoom x display scale pixels per page pixel.
 */
export function chromeClip({ zoom = 1, ...clip }: PageClip): Viewport {
  return {
    x: clip.x * zoom,
    y: clip.y * zoom,
    width: clip.width * zoom,
    height: clip.height * zoom,
    scale: clip.scale,
  }
}
