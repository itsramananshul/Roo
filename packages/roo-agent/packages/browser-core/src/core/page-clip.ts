import type {
  GetLayoutMetricsResult,
  Viewport,
} from '@roo/cdp-protocol/domains/page'

/**
 * Three kinds of pixels meet in a picture of a page:
 *
 * - page (CSS) pixels: what getBoundingClientRect reports and mouse events take;
 * - screen units, in which Chrome takes a clip: page pixels times the page's
 *   own zoom (Ctrl +/-);
 * - picture pixels: screen units times `scale` and the display's scale (1.25 on
 *   a Windows display at 125%, 2 on Retina), which Chrome always adds.
 */

/** A part of the page to capture, in page pixels. */
export interface PageClip extends Viewport {
  /** The page's own zoom, when it is not 100%. */
  zoom?: number
}

/** The page's own zoom, 1.5 at 150%. The display's scale is not part of it. */
export function pageZoom(
  metrics: Pick<GetLayoutMetricsResult, 'cssVisualViewport'>,
): number {
  return metrics.cssVisualViewport?.zoom || 1
}

/** The clip as Page.captureScreenshot takes it, in screen units. */
export function chromeClip({ zoom = 1, ...clip }: PageClip): Viewport {
  return {
    x: clip.x * zoom,
    y: clip.y * zoom,
    width: clip.width * zoom,
    height: clip.height * zoom,
    scale: clip.scale,
  }
}

/** Picture pixels, before the display's scale, that one page pixel takes. */
export function pictureScale({
  scale,
  zoom = 1,
}: Pick<PageClip, 'scale' | 'zoom'>): number {
  return scale * zoom
}
