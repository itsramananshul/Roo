import { basename, isAbsolute } from 'node:path'
import { Jimp } from 'jimp'
import { z } from 'zod/v4'
import {
  readDocumentFile,
  resolveReadableDocumentPath,
} from '../documents/read-policy'
import {
  GLYPH_HEIGHT,
  GLYPH_WIDTH,
  glyph,
  unsupportedCharacters,
} from './bitmap-font'
import { defineTool, errorResult, type ToolContext } from './framework'
import {
  writeNamedToolOutputFile,
  writeTempToolOutputBinaryFile,
} from './output-file'

/**
 * Marks up an image (or a fresh screenshot of a page) with rectangles, arrows
 * and text labels, for showing the user where something is. Drawing works on
 * the raw RGBA bitmap so it needs no fonts or native code; the result is a new
 * PNG and the source image is never modified.
 */

const MAX_IMAGE_BYTES = 40 * 1024 * 1024
const MAX_SHAPES = 200
const DEFAULT_COLOR = '#E11D48'

const NAMED_COLORS: Record<string, string> = {
  red: '#E11D48',
  green: '#16A34A',
  blue: '#2563EB',
  yellow: '#FACC15',
  orange: '#F97316',
  purple: '#9333EA',
  pink: '#EC4899',
  black: '#111111',
  white: '#FFFFFF',
}

export interface Rgb {
  r: number
  g: number
  b: number
}

export function parseColor(value: string | undefined): Rgb {
  const hex = (
    NAMED_COLORS[value?.toLowerCase() ?? ''] ??
    value ??
    DEFAULT_COLOR
  )
    .replace(/^#/, '')
    .trim()
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((char) => char + char)
          .join('')
      : hex
  if (!/^[0-9a-f]{6}$/i.test(full)) return parseColor(DEFAULT_COLOR)
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  }
}

export interface Bitmap {
  width: number
  height: number
  data: Uint8Array | Buffer
}

/** Alpha-blends one pixel; coordinates outside the image are ignored. */
function blend(bitmap: Bitmap, x: number, y: number, color: Rgb, alpha = 1) {
  const px = Math.round(x)
  const py = Math.round(y)
  if (px < 0 || py < 0 || px >= bitmap.width || py >= bitmap.height) return
  const index = (py * bitmap.width + px) * 4
  const data = bitmap.data
  data[index] = Math.round(color.r * alpha + data[index] * (1 - alpha))
  data[index + 1] = Math.round(color.g * alpha + data[index + 1] * (1 - alpha))
  data[index + 2] = Math.round(color.b * alpha + data[index + 2] * (1 - alpha))
  data[index + 3] = Math.max(data[index + 3], Math.round(alpha * 255))
}

export function fillRect(
  bitmap: Bitmap,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Rgb,
  alpha = 1,
) {
  const x0 = Math.max(0, Math.round(x))
  const y0 = Math.max(0, Math.round(y))
  const x1 = Math.min(bitmap.width, Math.round(x + width))
  const y1 = Math.min(bitmap.height, Math.round(y + height))
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) blend(bitmap, px, py, color, alpha)
  }
}

export function strokeRect(
  bitmap: Bitmap,
  x: number,
  y: number,
  width: number,
  height: number,
  thickness: number,
  color: Rgb,
) {
  const t = Math.max(1, thickness)
  fillRect(bitmap, x, y, width, t, color)
  fillRect(bitmap, x, y + height - t, width, t, color)
  fillRect(bitmap, x, y, t, height, color)
  fillRect(bitmap, x + width - t, y, t, height, color)
}

function fillDisc(
  bitmap: Bitmap,
  cx: number,
  cy: number,
  radius: number,
  color: Rgb,
) {
  const r = Math.max(0.5, radius)
  for (let py = Math.floor(cy - r); py <= Math.ceil(cy + r); py++) {
    for (let px = Math.floor(cx - r); px <= Math.ceil(cx + r); px++) {
      if ((px - cx) ** 2 + (py - cy) ** 2 <= r * r) blend(bitmap, px, py, color)
    }
  }
}

function drawLine(
  bitmap: Bitmap,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
  color: Rgb,
) {
  const length = Math.hypot(x2 - x1, y2 - y1)
  const steps = Math.max(1, Math.ceil(length * 2))
  for (let step = 0; step <= steps; step++) {
    const t = step / steps
    fillDisc(
      bitmap,
      x1 + (x2 - x1) * t,
      y1 + (y2 - y1) * t,
      thickness / 2,
      color,
    )
  }
}

function fillTriangle(bitmap: Bitmap, points: [number, number][], color: Rgb) {
  const [[ax, ay], [bx, by], [cx, cy]] = points
  const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
  if (area === 0) return
  const minX = Math.floor(Math.min(ax, bx, cx))
  const maxX = Math.ceil(Math.max(ax, bx, cx))
  const minY = Math.floor(Math.min(ay, by, cy))
  const maxY = Math.ceil(Math.max(ay, by, cy))
  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      const w0 = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / area
      const w1 = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / area
      const w2 = 1 - w0 - w1
      if (w0 >= 0 && w1 >= 0 && w2 >= 0) blend(bitmap, px, py, color)
    }
  }
}

/** Draws an arrow whose head points at (x2, y2). */
export function drawArrow(
  bitmap: Bitmap,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
  color: Rgb,
) {
  const length = Math.hypot(x2 - x1, y2 - y1)
  if (length === 0) return
  const head = Math.min(Math.max(12, thickness * 4), length * 0.6)
  const ux = (x2 - x1) / length
  const uy = (y2 - y1) / length
  const baseX = x2 - ux * head
  const baseY = y2 - uy * head
  // The shaft stops at the head's base so the tip stays sharp.
  drawLine(bitmap, x1, y1, baseX, baseY, thickness, color)
  const half = head * 0.55
  fillTriangle(
    bitmap,
    [
      [x2, y2],
      [baseX - uy * half, baseY + ux * half],
      [baseX + uy * half, baseY - ux * half],
    ],
    color,
  )
}

/** Width and height in pixels of a label drawn at integer `scale`. */
export function measureText(
  text: string,
  scale: number,
): { width: number; height: number } {
  const lines = text.normalize('NFC').split('\n')
  const longest = Math.max(...lines.map((line) => [...line].length), 0)
  return {
    width: longest ? (longest * (GLYPH_WIDTH + 1) - 1) * scale : 0,
    height: (lines.length * (GLYPH_HEIGHT + 1) - 1) * scale,
  }
}

function drawText(
  bitmap: Bitmap,
  text: string,
  x: number,
  y: number,
  scale: number,
  color: Rgb,
) {
  text
    .normalize('NFC')
    .split('\n')
    .forEach((line, lineIndex) => {
      ;[...line].forEach((char, charIndex) => {
        const rows = glyph(char)
        const originX = x + charIndex * (GLYPH_WIDTH + 1) * scale
        const originY = y + lineIndex * (GLYPH_HEIGHT + 1) * scale
        rows.forEach((row, rowIndex) => {
          row.forEach((ink, column) => {
            if (ink) {
              fillRect(
                bitmap,
                originX + column * scale,
                originY + rowIndex * scale,
                scale,
                scale,
                color,
              )
            }
          })
        })
      })
    })
}

/** Draws a filled label box with contrasting text, kept inside the image. */
export function drawLabel(
  bitmap: Bitmap,
  text: string,
  x: number,
  y: number,
  scale: number,
  background: Rgb,
) {
  const pad = 2 * scale
  const size = measureText(text, scale)
  const boxW = size.width + pad * 2
  const boxH = size.height + pad * 2
  const left = Math.min(Math.max(0, x), Math.max(0, bitmap.width - boxW))
  const top = Math.min(Math.max(0, y), Math.max(0, bitmap.height - boxH))
  fillRect(bitmap, left, top, boxW, boxH, background)
  const luminance =
    (0.299 * background.r + 0.587 * background.g + 0.114 * background.b) / 255
  const ink =
    luminance > 0.6 ? { r: 17, g: 17, b: 17 } : { r: 255, g: 255, b: 255 }
  drawText(bitmap, text, left + pad, top + pad, scale, ink)
}

const shapeInput = z
  .object({
    type: z.enum(['rect', 'arrow', 'text']),
    x: z.number().describe('rect: left; arrow: tail x; text: left.'),
    y: z.number().describe('rect: top; arrow: tail y; text: top.'),
    width: z.number().positive().optional().describe('rect width.'),
    height: z.number().positive().optional().describe('rect height.'),
    toX: z.number().optional().describe('arrow: head x (what it points at).'),
    toY: z.number().optional().describe('arrow: head y.'),
    text: z
      .string()
      .max(200)
      .optional()
      .describe('text: the label; rect/arrow: optional caption.'),
    color: z
      .string()
      .optional()
      .describe(
        'Hex "#RRGGBB" or red/green/blue/yellow/orange/purple/pink/black/white. Default red.',
      ),
    thickness: z
      .number()
      .int()
      .min(1)
      .max(40)
      .optional()
      .describe('Line width (default 4).'),
    fill: z
      .boolean()
      .optional()
      .describe('rect: translucent fill (highlight).'),
    textSize: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe('Label scale 1-8 (default 2).'),
  })
  .strict()

export type AnnotationShape = z.infer<typeof shapeInput>

/** A shape already in bitmap pixels, with its resolved style. */
interface PixelShape {
  shape: AnnotationShape
  color: Rgb
  thickness: number
  textScale: number
  px: (value: number) => number
}

function drawRectShape(
  { shape, color, thickness, textScale, px }: PixelShape,
  bitmap: Bitmap,
) {
  if (shape.width === undefined || shape.height === undefined) {
    return 'rect needs width and height.'
  }
  const [x, y, width, height] = [
    px(shape.x),
    px(shape.y),
    px(shape.width),
    px(shape.height),
  ]
  if (shape.fill) fillRect(bitmap, x, y, width, height, color, 0.25)
  strokeRect(bitmap, x, y, width, height, thickness, color)
  if (shape.text) {
    // Caption above the box, or below it when the box touches the top edge.
    const labelHeight =
      measureText(shape.text, textScale).height + 4 * textScale
    const top = y - labelHeight >= 0 ? y - labelHeight : y + height
    drawLabel(bitmap, shape.text, x, top, textScale, color)
  }
  return undefined
}

function drawArrowShape(
  { shape, color, thickness, textScale, px }: PixelShape,
  bitmap: Bitmap,
) {
  if (shape.toX === undefined || shape.toY === undefined) {
    return 'arrow needs toX and toY.'
  }
  drawArrow(
    bitmap,
    px(shape.x),
    px(shape.y),
    px(shape.toX),
    px(shape.toY),
    thickness,
    color,
  )
  if (shape.text) {
    // Caption centred over the tail, away from what the arrow points at.
    const size = measureText(shape.text, textScale)
    drawLabel(
      bitmap,
      shape.text,
      px(shape.x) - size.width / 2,
      px(shape.y) - size.height - 6 * textScale,
      textScale,
      color,
    )
  }
  return undefined
}

function drawTextShape(
  { shape, color, textScale, px }: PixelShape,
  bitmap: Bitmap,
) {
  if (!shape.text) return 'text needs text.'
  drawLabel(bitmap, shape.text, px(shape.x), px(shape.y), textScale, color)
  return undefined
}

const SHAPE_DRAWERS = {
  rect: drawRectShape,
  arrow: drawArrowShape,
  text: drawTextShape,
} as const

/**
 * Applies shapes to the bitmap in order. Coordinates, line widths and text
 * sizes are multiplied by `scale`, so marks keep their look on 2x captures.
 */
/** Characters in the shapes' labels that the bitmap font cannot draw. */
export function undrawableCharacters(
  shapes: readonly AnnotationShape[],
): string[] {
  const missing: string[] = []
  for (const shape of shapes) {
    if (!shape.text) continue
    for (const char of unsupportedCharacters(shape.text)) {
      if (!missing.includes(char)) missing.push(char)
    }
  }
  return missing
}

export function drawShapes(
  bitmap: Bitmap,
  shapes: AnnotationShape[],
  scale: number,
): string[] {
  const problems: string[] = []
  shapes.forEach((shape, index) => {
    const problem = SHAPE_DRAWERS[shape.type](
      {
        shape,
        color: parseColor(shape.color),
        thickness: Math.max(1, Math.round((shape.thickness ?? 4) * scale)),
        textScale: Math.max(1, Math.round((shape.textSize ?? 2) * scale)),
        px: (value) => value * scale,
      },
      bitmap,
    )
    if (problem) problems.push(`shapes[${index}] ${problem}`)
  })
  return problems
}

async function loadSource(
  args: { path?: string; page?: number },
  ctx: ToolContext,
): Promise<{ bytes: Buffer; cssScale: number; label: string }> {
  if (args.path !== undefined) {
    if (!isAbsolute(args.path)) throw new Error('path must be absolute.')
    // Same rule as document_read, so annotating cannot read arbitrary images.
    const resolved = await resolveReadableDocumentPath(args.path)
    const info = { size: resolved.size }
    if (info.size > MAX_IMAGE_BYTES) {
      throw new Error(
        `image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`,
      )
    }
    return {
      bytes: await readDocumentFile(resolved.path),
      cssScale: 1,
      label: basename(args.path),
    }
  }
  const page = args.page as number
  const shot = await ctx.session.screenshot(page, { format: 'png' })
  const bytes = Buffer.from(shot.data, 'base64')
  // Page coordinates are CSS pixels; the capture is in device pixels.
  const { session } = await ctx.session.pages.getSession(page)
  const viewport = await session.Runtime.evaluate({
    expression: 'window.innerWidth',
    returnByValue: true,
  })
  const innerWidth = Number(viewport.result?.value)
  const image = await Jimp.read(bytes)
  const cssScale =
    Number.isFinite(innerWidth) && innerWidth > 0
      ? image.bitmap.width / innerWidth
      : 1
  return { bytes, cssScale, label: `page ${page}` }
}

export const image_annotate = defineTool({
  name: 'image_annotate',
  description:
    'Draw rectangles, arrows and text labels on an image and save the result as a new PNG, returning it inline plus its path. Source: `path` (absolute path to a PNG/JPEG, e.g. from screenshot_marks or download) with coordinates in image pixels, or `page` to annotate a fresh screenshot of the visible viewport with coordinates in CSS pixels (the same x/y that screenshot_marks reports). Text uses a small built-in font: plain Latin with common accents and symbols work; other characters are drawn as "?" and listed in the result. Use it to show the user where something is. The source file is never modified.',
  input: z
    .object({
      path: z
        .string()
        .optional()
        .describe('Absolute path of the source image.'),
      page: z
        .number()
        .int()
        .optional()
        .describe('Annotate a fresh screenshot of this page instead.'),
      shapes: z.array(shapeInput).min(1).max(MAX_SHAPES),
      scale: z
        .number()
        .positive()
        .max(10)
        .optional()
        .describe(
          'Multiply every coordinate by this factor (e.g. a devicePixelRatio). Applied on top of the page CSS-to-pixel scaling.',
        ),
      filename: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'Output file name without extension. Defaults to a unique name.',
        ),
    })
    .strict(),
  annotations: { title: 'Annotate an image', readOnlyHint: true },
  handler: async (args, ctx) => {
    if ((args.path === undefined) === (args.page === undefined)) {
      return errorResult('image_annotate: provide exactly one of path or page.')
    }
    const source = await loadSource(args, ctx)
    const image = await Jimp.read(source.bytes)
    const missing = undrawableCharacters(args.shapes)
    const problems = drawShapes(
      image.bitmap,
      args.shapes,
      source.cssScale * (args.scale ?? 1),
    )
    if (problems.length)
      return errorResult(`image_annotate: ${problems.join(' ')}`)
    const png = new Uint8Array(await image.getBuffer('image/png'))
    const path = args.filename
      ? await writeNamedToolOutputFile({
          filename: args.filename,
          extension: 'png',
          content: png,
        })
      : await writeTempToolOutputBinaryFile({
          toolName: 'image-annotate',
          extension: 'png',
          content: png,
          forUser: true,
        })
    return {
      content: [
        {
          type: 'image',
          data: Buffer.from(png).toString('base64'),
          mimeType: 'image/png',
        },
        {
          type: 'text',
          text: `Annotated ${source.label} with ${args.shapes.length} shape(s). Saved to: ${path}${
            missing.length > 0
              ? `\nCould not draw these characters, shown as "?": ${missing.map((char) => JSON.stringify(char)).join(', ')}`
              : ''
          }`,
        },
      ],
      structuredContent: {
        path,
        width: image.bitmap.width,
        height: image.bitmap.height,
        shapes: args.shapes.length,
        bytes: png.length,
        ...(missing.length > 0 && { unsupportedCharacters: missing }),
      },
    }
  },
})
