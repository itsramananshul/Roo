/** How far two sizes may be apart from rounding to whole pixels alone. */
const ROUNDING_PX = 1

interface Size {
  width: number
  height: number
}

/**
 * How to get from a picture to the page (CSS) pixels that `act` and `region`
 * take. Chrome multiplies every capture by the display's scale (1.25 on a
 * Windows display at 125%, 2 on Retina) and by the page's zoom, so a point
 * read off the picture is otherwise a different point on the page. Undefined
 * when both are the same.
 */
export function pagePixelsNote(
  image: Size,
  /** What the picture shows, in page pixels. */
  shown: Size,
  /** The kind of picture, or where in the viewport a region starts. */
  kind: 'viewport' | 'fullPage' | { x: number; y: number },
): string | undefined {
  // The longer side: rounded to whole pixels, it is off by the least.
  const side = shown.height > shown.width ? 'height' : 'width'
  if (!(shown[side] > 0 && image[side] > 0)) return undefined
  const same = Math.abs(image[side] - shown[side]) <= ROUNDING_PX
  const factor = same ? 1 : Number((image[side] / shown[side]).toPrecision(5))
  const intro = `This image is ${image.width}x${image.height} pixels`
  if (typeof kind === 'object') {
    if (same && kind.x === 0 && kind.y === 0) return undefined
    return `${intro}. For coordinates in act: x = ${kind.x} + image x / ${factor}, y = ${kind.y} + image y / ${factor}.`
  }
  if (same) return undefined
  const what =
    kind === 'fullPage'
      ? 'the whole page (y counts from its top, not from the visible part)'
      : 'the visible page'
  return `${intro}; ${what} is ${Math.round(shown.width)}x${Math.round(shown.height)}. For coordinates in act or region, divide image x and y by ${factor}.`
}
