/**
 * Drawing half of the working-tab favicon marker (see faviconMarker.ts):
 * which page icon to draw, and the canvas copy of it with Roo's orange dot.
 */

/** Roo's glow orange (the glow overlay's rgba(251, 102, 24)). */
export const MARK_COLOR = '#fb6618'
const NEUTRAL_COLOR = '#9aa0a6'
/** Canvas edge in pixels: a 16dip tab icon on a 2x display. */
export const ICON_SIZE = 32
const LOAD_TIMEOUT_MS = 3000

export interface IconCandidate {
  href: string
  sizes?: string | null
  type?: string | null
}

/** True for `icon` and `shortcut icon`; not apple-touch-icon or mask-icon. */
export function isIconRel(rel: string | null | undefined): boolean {
  return (rel ?? '').toLowerCase().split(/\s+/).includes('icon')
}

/** Largest declared edge; vector icons ('any' or SVG) fit any size. */
function declaredSize(candidate: IconCandidate, target: number) {
  if (
    candidate.type?.toLowerCase() === 'image/svg+xml' ||
    /\.svg(?:[?#]|$)/i.test(candidate.href)
  ) {
    return target
  }
  const tokens = (candidate.sizes ?? '').toLowerCase().trim().split(/\s+/)
  if (tokens.includes('any')) return target
  let largest: number | undefined
  for (const token of tokens) {
    const match = /^(\d+)x(\d+)$/.exec(token)
    if (match) {
      largest = Math.max(largest ?? 0, Number(match[1]), Number(match[2]))
    }
  }
  return largest
}

/**
 * Picks the icon to draw: the smallest one that still fills the canvas
 * (vector icons fit exactly; undeclared sizes count as nearly fitting), else
 * the largest smaller one; later links win ties. With no usable link, http(s) pages fall
 * back to /favicon.ico as Chrome does; other pages get no source (the caller
 * draws the neutral default).
 */
export function pickIconSource(
  candidates: readonly IconCandidate[],
  pageUrl: string,
  target = ICON_SIZE,
): string | null {
  let best: { href: string; rank: [number, number] } | undefined
  for (const candidate of candidates) {
    const href = resolveUrl(candidate.href.trim(), pageUrl)
    if (!href || !/^(https?|data|blob):/i.test(href)) continue
    const size = declaredSize(candidate, target)
    // An undeclared size (often a multi-size .ico) probably fits, but an icon
    // declared at exactly the canvas size is the safer pick.
    const rank: [number, number] =
      size === undefined
        ? [0, 0.5]
        : size >= target
          ? [0, size - target]
          : [1, target - size]
    if (
      !best ||
      rank[0] < best.rank[0] ||
      (rank[0] === best.rank[0] && rank[1] <= best.rank[1])
    ) {
      best = { href, rank }
    }
  }
  if (best) return best.href
  try {
    const page = new URL(pageUrl)
    return /^https?:$/.test(page.protocol)
      ? new URL('/favicon.ico', page).href
      : null
  } catch {
    return null
  }
}

function resolveUrl(href: string, base: string): string | null {
  if (!href) return null
  try {
    return new URL(href, base).href
  } catch {
    return null
  }
}

/** Where the dot sits (top-right) and the transparent ring cut around it. */
export function dotGeometry(size = ICON_SIZE) {
  const radius = size * 0.22
  const ring = size / 16
  const center = size - radius - ring / 2
  return { cx: center, cy: size - center, radius, cutRadius: radius + ring }
}

/** The 2D context calls drawMarkedIcon makes; a fake records them in tests. */
export type IconPainter = Pick<
  CanvasRenderingContext2D,
  | 'clearRect'
  | 'drawImage'
  | 'beginPath'
  | 'arc'
  | 'fill'
  | 'stroke'
  | 'moveTo'
  | 'lineTo'
  | 'fillStyle'
  | 'strokeStyle'
  | 'lineWidth'
  | 'globalCompositeOperation'
>

/**
 * Paints the icon (or a neutral globe when there is none), cuts a transparent
 * ring so the dot reads on light and dark tab strips, then paints the dot.
 */
export function drawMarkedIcon(
  painter: IconPainter,
  image: CanvasImageSource | null,
  size = ICON_SIZE,
): void {
  painter.clearRect(0, 0, size, size)
  if (image) {
    painter.drawImage(image, 0, 0, size, size)
  } else {
    drawNeutralIcon(painter, size)
  }
  const dot = dotGeometry(size)
  painter.globalCompositeOperation = 'destination-out'
  painter.beginPath()
  painter.arc(dot.cx, dot.cy, dot.cutRadius, 0, Math.PI * 2)
  painter.fill()
  painter.globalCompositeOperation = 'source-over'
  painter.fillStyle = MARK_COLOR
  painter.beginPath()
  painter.arc(dot.cx, dot.cy, dot.radius, 0, Math.PI * 2)
  painter.fill()
}

function drawNeutralIcon(painter: IconPainter, size: number): void {
  const center = size / 2
  const radius = size * 0.38
  painter.strokeStyle = NEUTRAL_COLOR
  painter.lineWidth = size / 14
  painter.beginPath()
  painter.arc(center, center, radius, 0, Math.PI * 2)
  painter.stroke()
  painter.beginPath()
  painter.moveTo(center - radius, center)
  painter.lineTo(center + radius, center)
  painter.stroke()
}

/**
 * Renders the marked icon as a PNG data URL. A source that fails to load,
 * times out or is cross-origin without CORS (which would taint the canvas)
 * falls back to the neutral icon; null when no canvas is available.
 */
export async function renderMarkedFavicon(
  source: string | null,
  doc: Document = document,
): Promise<string | null> {
  const image = source ? await loadImage(source).catch(() => null) : null
  if (image) {
    const url = paint(doc, image)
    if (url) return url
  }
  return paint(doc, null)
}

function paint(doc: Document, image: HTMLImageElement | null): string | null {
  try {
    const canvas = doc.createElement('canvas')
    canvas.width = ICON_SIZE
    canvas.height = ICON_SIZE
    const context = canvas.getContext('2d')
    if (!context) return null
    drawMarkedIcon(context, image)
    return canvas.toDataURL('image/png')
  } catch {
    // A tainted canvas or an image that cannot be decoded.
    return null
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    const timer = setTimeout(
      () => reject(new Error('icon load timed out')),
      LOAD_TIMEOUT_MS,
    )
    image.crossOrigin = 'anonymous'
    image.onload = () => {
      clearTimeout(timer)
      resolve(image)
    }
    image.onerror = () => {
      clearTimeout(timer)
      reject(new Error('icon failed to load'))
    }
    image.src = src
  })
}
