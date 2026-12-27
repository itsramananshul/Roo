/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PDF text layer extraction. Scanned pages are detected here (a page whose
 * text layer is empty or nearly so, or a picture with only a stamp as text)
 * and handed to OCR by the caller. Values
 * filled into a form are not part of the text layer and are read separately.
 */

import {
  getDocumentProxy,
  getResolvedPDFJS,
  type StructuredTextItem,
} from 'unpdf'
import { EmbeddedCMapBinaryDataFactory } from './pdf-cmaps'
import { normalizeWhitespace } from './text'

/**
 * A page with fewer non-whitespace characters than this in its text layer is
 * treated as scanned. Scans often carry a stray page number or a producer
 * stamp, so "zero" would miss them; a real text page has far more than this.
 */
export const SCANNED_PAGE_MAX_CHARS = 24

/**
 * A scan can also carry printed text: a court or fax header, a Bates number,
 * a signing service's stamp. Up to this many characters, a page is checked
 * for a picture that covers most of it.
 */
const STAMP_MAX_CHARS = 300
const SCAN_MIN_PAGE_SHARE = 0.5
/** Text render mode of the hidden text a scanner's own OCR leaves behind. */
const INVISIBLE_TEXT = 3

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>
type Matrix = readonly number[]

export interface PdfTextLayer {
  pageCount: number
  /** Text per page, in order. */
  pages: string[]
  /**
   * Zero-based indexes of pages that are a picture with only a little text.
   * The search ends after `maxStampedScans`, as it has to decode each picture.
   */
  stampedScans: number[]
  /** Set when the PDF has a form someone can fill in. */
  form?: PdfFormValues
}

export interface PdfFormValues {
  /** "name: value" lines per page, in order; a field counts for its first page. */
  pages: string[][]
  total: number
  /** Fields with no value, and boxes that are not ticked. */
  empty: number
}

/** What pdf.js reports about a form field on a page. */
interface FormWidget {
  subtype?: string
  fieldType?: string | null
  fieldName?: string
  alternativeText?: string
  fieldValue?: string | string[] | null
  options?: { exportValue: string; displayValue: string }[]
  checkBox?: boolean
  exportValue?: string
  radioButton?: boolean
  buttonValue?: string | null
  pushButton?: boolean
  password?: boolean
  hidden?: boolean
  annotationFlags?: number
}

const NO_VIEW_FLAG = 1 << 5

export async function readPdfTextLayer(
  bytes: Uint8Array,
  options: { maxStampedScans: number; signal?: AbortSignal },
): Promise<PdfTextLayer> {
  // pdf.js may transfer (detach) the buffer it is given; hand it a copy so
  // the caller's bytes stay usable for OCR or a retry.
  const pdf = await getDocumentProxy(new Uint8Array(bytes), {
    BinaryDataFactory: EmbeddedCMapBinaryDataFactory,
    fontExtraProperties: true,
  })
  try {
    const totalPages = pdf.numPages
    const pages: string[] = []
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const items = await readPageTextItems(pdf, pageNumber)
      pages.push(normalizeWhitespace(layoutPdfItems(items)))
    }
    const form = await readFormValues(pdf, totalPages)
    const stampedScans = await findStampedScans(pdf, pages, options)
    return {
      pageCount: totalPages,
      pages,
      stampedScans,
      ...(form && { form }),
    }
  } finally {
    await pdf.loadingTask.destroy().catch(() => {})
  }
}

const MISSING_GLYPH = '\ufffd'

/**
 * Glyph names that only name a position in a custom encoding, not a letter.
 * PDF.js maps the others from its glyph list and keeps the standard names.
 */
function isUnnamedGlyph(name: string): boolean {
  if (!name || name.startsWith('.')) return true
  if (/^g[0-9a-fA-F]{4}$/.test(name) || /^G[0-9a-fA-F]{2}$/.test(name)) {
    return false
  }
  return /^(?:g|cid|gid|glyph|glyphid|glyphindex|index)[-_]?\d+$/i.test(name)
}

interface FontDifferences {
  differences?: Map<number, string>
}

function fallbackGlyphChars(font: unknown): string[] {
  const differences = (font as FontDifferences | undefined)?.differences
  if (!(differences instanceof Map)) return []
  const chars: string[] = []
  for (const [code, name] of differences) {
    if (code < 0 || code > 0xffff) continue
    if (isUnnamedGlyph(name)) chars.push(String.fromCharCode(code))
  }
  return chars
}

interface RawPageTextItem {
  str: string
  fontName?: string
  transform: number[]
  width: number
  height: number
  dir: StructuredTextItem['dir']
  hasEOL: boolean
}

function isRawPageTextItem(item: unknown): item is RawPageTextItem {
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof (item as { str?: unknown }).str === 'string' &&
    Array.isArray((item as { transform?: unknown }).transform)
  )
}

/**
 * PDF text items for one page, with a gap in place of the code character
 * PDF.js falls back to for a glyph name it does not know.
 */
async function readPageTextItems(
  pdf: PdfDocument,
  pageNumber: number,
): Promise<StructuredTextItem[]> {
  const page = await pdf.getPage(pageNumber)
  const content = await page.getTextContent()
  const raw = content.items.filter(isRawPageTextItem) as RawPageTextItem[]
  if (raw.length === 0) return []
  // Loading the page's fonts makes their differences available for lookup.
  await page.getOperatorList().catch(() => undefined)
  const store = (
    page as unknown as {
      commonObjs?: { get(name: string): unknown }
    }
  ).commonObjs
  const fallbackChars = new Map<string, string[]>()
  for (const item of raw) {
    const fontName = item.fontName
    if (!fontName || fallbackChars.has(fontName)) continue
    let chars: string[] = []
    try {
      chars = fallbackGlyphChars(store?.get(fontName))
    } catch {
      chars = []
    }
    fallbackChars.set(fontName, chars)
  }
  return raw.map((item) => {
    const [_a, _b, c, d, e, f] = item.transform
    const fontName = item.fontName ?? ''
    let str = item.str
    for (const char of fallbackChars.get(fontName) ?? []) {
      if (str.includes(char)) str = str.replaceAll(char, MISSING_GLYPH)
    }
    return {
      str,
      x: e,
      y: f,
      width: item.width,
      height: item.height,
      fontSize: Math.hypot(c, d),
      fontFamily: content.styles[fontName]?.fontFamily ?? '',
      dir: item.dir,
      hasEOL: item.hasEOL,
    }
  })
}

/**
 * Rebuilds a page's text from its text items. Items on the same baseline form
 * a row, top to bottom; a wide horizontal gap becomes a tab so table columns
 * stay apart, and pdf.js's end-of-line marks are replaced by positions.
 */
export function layoutPdfItems(items: readonly StructuredTextItem[]): string {
  const rows: Array<{
    y: number
    height: number
    items: StructuredTextItem[]
  }> = []
  for (const item of items) {
    if (!item.str.trim()) continue
    const height = item.fontSize || item.height || 10
    const row = rows.find(
      (candidate) =>
        Math.abs(candidate.y - item.y) <=
        Math.max(2, Math.max(candidate.height, height) * 0.35),
    )
    if (row) {
      row.items.push(item)
      row.height = Math.max(row.height, height)
    } else {
      rows.push({ y: item.y, height, items: [item] })
    }
  }
  return rows
    .sort((a, b) => b.y - a.y)
    .map((row) => layoutRowInDirection(row.items))
    .join('\n')
}

function layoutRowInDirection(items: StructuredTextItem[]): string {
  const rtl =
    items.find((item) => item.dir === 'ltr' || item.dir === 'rtl')?.dir ===
    'rtl'
  if (!rtl) return layoutRow(items.sort((a, b) => a.x - b.x))
  const right = Math.max(...items.map((item) => item.x + item.width))
  return layoutRow(
    items
      .map((item) => ({
        ...item,
        x: right - (item.x + item.width),
      }))
      .sort((a, b) => a.x - b.x),
  )
}

function layoutRow(items: readonly StructuredTextItem[]): string {
  let text = ''
  let previous: StructuredTextItem | undefined
  for (const item of items) {
    if (previous) {
      const gap = item.x - (previous.x + previous.width)
      const fontSize = previous.fontSize || previous.height || 10
      const charWidth =
        previous.width / Math.max(1, previous.str.length) || fontSize * 0.5
      if (gap > charWidth * 1.5) text += '\t'
      else if (gap > charWidth * 0.2) text += ' '
    }
    text += item.str
    previous = item
  }
  return text.trimEnd()
}

async function findStampedScans(
  pdf: PdfDocument,
  pages: readonly string[],
  options: { maxStampedScans: number; signal?: AbortSignal },
): Promise<number[]> {
  const found: number[] = []
  for (const [index, text] of pages.entries()) {
    const chars = countChars(text)
    if (chars < SCANNED_PAGE_MAX_CHARS || chars > STAMP_MAX_CHARS) continue
    if (found.length >= options.maxStampedScans) break
    options.signal?.throwIfAborted()
    // A page that cannot be drawn must not cost the reader its text.
    if (await isStampedScan(pdf, index).catch(() => false)) found.push(index)
  }
  return found
}

/** Follows the page's drawing commands and adds up the area of its pictures. */
async function isStampedScan(
  pdf: PdfDocument,
  index: number,
): Promise<boolean> {
  const { OPS } = await getResolvedPDFJS()
  const page = await pdf.getPage(index + 1)
  try {
    const { fnArray, argsArray } = await page.getOperatorList()
    const [left = 0, bottom = 0, right = 0, top = 0] = page.view
    let matrix: Matrix = [1, 0, 0, 1, 0, 0]
    const saved: Matrix[] = []
    let covered = 0
    const addPicture = (at: Matrix) => {
      // A picture fills the unit square of its matrix.
      const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = at
      const xs = [e, e + a, e + c, e + a + c]
      const ys = [f, f + b, f + d, f + b + d]
      const width =
        Math.min(right, Math.max(...xs)) - Math.max(left, Math.min(...xs))
      const height =
        Math.min(top, Math.max(...ys)) - Math.max(bottom, Math.min(...ys))
      if (width > 0 && height > 0) covered += width * height
    }
    for (const [position, op] of fnArray.entries()) {
      const args = argsArray[position]
      switch (op) {
        case OPS.save:
          saved.push(matrix)
          break
        case OPS.restore:
        case OPS.paintFormXObjectEnd:
          matrix = saved.pop() ?? matrix
          break
        case OPS.transform:
          matrix = multiply(matrix, args)
          break
        case OPS.paintFormXObjectBegin:
          saved.push(matrix)
          if (args[0]) matrix = multiply(matrix, args[0])
          break
        case OPS.setTextRenderingMode:
          // The scanner already read this page; its text is the page's text.
          if (args[0] === INVISIBLE_TEXT) return false
          break
        case OPS.paintImageXObject:
        case OPS.paintImageMaskXObject:
        case OPS.paintInlineImageXObject:
          addPicture(matrix)
          break
        // Scans cut into many strips arrive as one command.
        case OPS.paintInlineImageXObjectGroup:
        case OPS.paintImageMaskXObjectGroup:
          for (const strip of args.at(-1) as { transform: Matrix }[]) {
            addPicture(multiply(matrix, strip.transform))
          }
          break
      }
    }
    return covered >= (right - left) * (top - bottom) * SCAN_MIN_PAGE_SHARE
  } finally {
    page.cleanup()
  }
}

function multiply(m: Matrix, n: Matrix): Matrix {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = m
  const [g = 0, h = 0, i = 0, j = 0, k = 0, l = 0] = n
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ]
}

async function readFormValues(
  pdf: PdfDocument,
  pageCount: number,
): Promise<PdfFormValues | undefined> {
  const fields = new Map<string, { page: number; widgets: FormWidget[] }>()
  for (let page = 0; page < pageCount; page++) {
    // A damaged form must not cost the reader the text of the document.
    const widgets: FormWidget[] = await pdf
      .getPage(page + 1)
      .then((proxy) => proxy.getAnnotations())
      .catch(() => [])
    for (const widget of widgets) {
      if (!isReadableField(widget)) continue
      const name = widget.fieldName || widget.alternativeText || ''
      const field = fields.get(name)
      if (field) field.widgets.push(widget)
      else fields.set(name, { page, widgets: [widget] })
    }
  }
  if (fields.size === 0) return undefined

  const pages: string[][] = Array.from({ length: pageCount }, () => [])
  let empty = 0
  for (const [name, { page, widgets }] of fields) {
    const value = formValue(widgets).replace(/\s+/g, ' ').trim()
    if (value) {
      pages[page]?.push(`${widgets[0]?.alternativeText || name}: ${value}`)
    } else {
      empty++
    }
  }
  return { pages, total: fields.size, empty }
}

/** Fields a person sees and fills in: no buttons, signatures or hidden fields. */
function isReadableField(widget: FormWidget): boolean {
  return (
    widget.subtype === 'Widget' &&
    ['Tx', 'Btn', 'Ch'].includes(widget.fieldType ?? '') &&
    !widget.pushButton &&
    !widget.hidden &&
    !((widget.annotationFlags ?? 0) & NO_VIEW_FLAG)
  )
}

/** The value of one field; several boxes under one name are its choices. */
function formValue(widgets: FormWidget[]): string {
  const first = widgets[0]
  if (!first) return ''
  if (first.checkBox || first.radioButton) {
    const choice = (widget: FormWidget) =>
      widget.checkBox ? widget.exportValue : widget.buttonValue
    const ticked = new Set(
      widgets
        .filter((widget) => widget.fieldValue === choice(widget))
        .map(choice)
        .filter((value) => value && value !== 'Off'),
    )
    if (ticked.size === 0) return ''
    const isPlainBox = first.checkBox && new Set(widgets.map(choice)).size === 1
    return isPlainBox ? 'ticked' : [...ticked].join(', ')
  }
  const values = [first.fieldValue ?? []].flat().filter(Boolean)
  if (first.password) return values.length ? '(password, not shown)' : ''
  return values
    .map(
      (value) =>
        first.options?.find((option) => option.exportValue === value)
          ?.displayValue ?? value,
    )
    .join(', ')
}

/** Zero-based indexes of pages whose text layer looks empty. */
export function findScannedPages(pages: readonly string[]): number[] {
  const scanned: number[] = []
  for (const [index, text] of pages.entries()) {
    if (countChars(text) < SCANNED_PAGE_MAX_CHARS) {
      scanned.push(index)
    }
  }
  return scanned
}

function countChars(text: string): number {
  return text.replace(/\s+/g, '').length
}
