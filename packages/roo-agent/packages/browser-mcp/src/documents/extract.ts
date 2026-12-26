/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The document reader: bytes in, model-readable text out.
 *
 * One entry point for every surface that needs to read a file: composer
 * attachments (apps/server/src/agent/attachments.ts) and the `document_read`
 * / `document_parse_invoice` browser tools. Format support:
 *
 *   PDF                 unpdf text layer; scanned pages -> native OCR
 *   DOCX / XLSX / PPTX  OOXML parts via JSZip
 *   CSV / MD / TXT      decoded as text
 *   JSON                decoded, pretty-printed when minified
 *   HTML                tags stripped to readable text
 *   images              native OCR plus pixel dimensions
 *
 * Anything unreadable raises UnsupportedDocumentError with a reason a person
 * can understand; OCR that cannot run is reported in `ocr.status`, never
 * replaced by invented text.
 */

import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { makePrivateFolder } from '@roo/shared/private-folder'
import {
  type DocumentFormat,
  detectDocumentFormat,
  mediaTypeForName,
  normalizeMediaType,
  sniffImageMediaType,
} from './formats'
import { htmlToText } from './html'
import { type ImageDimensions, readImageDimensions } from './image'
import {
  MAX_OCR_PDF_PAGES,
  type OcrEngineName,
  OcrUnavailableError,
  ocrImageFile,
  ocrPdfPages,
} from './ocr'
import { extractDocx, extractPptx, extractXlsx } from './office'
import { findScannedPages, type PdfFormValues, readPdfTextLayer } from './pdf'
import { decodeText, normalizeWhitespace } from './text'

/** Largest file the reader will load into memory. */
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024

export interface OcrReport {
  /**
   * not-needed  the text layer was enough (or the format has no pixels)
   * used        OCR ran and its text is included
   * unavailable no OCR engine on this platform, or OCR was disabled
   * failed      the engine ran and errored; `detail` says why
   */
  status: 'not-needed' | 'used' | 'unavailable' | 'failed'
  engine?: OcrEngineName
  /** One-based page numbers that were OCR'd (PDFs). */
  pages?: number[]
  detail?: string
}

export interface ExtractedDocument {
  format: DocumentFormat
  mediaType: string
  text: string
  /** PDF pages, PPTX slides or XLSX sheets. */
  pageCount?: number
  image?: ImageDimensions
  /** XLSX: formulas shown in the text for lack of a result; they are no values. */
  formulas?: ReadonlySet<string>
  ocr: OcrReport
  /** Short caveats for the model, e.g. that OCR stopped at the page cap. */
  notes: string[]
}

export interface ExtractDocumentInput {
  bytes: Uint8Array
  name: string
  mediaType?: string
  /** When the bytes already live on disk, OCR reads this path instead of a temp copy. */
  sourcePath?: string
}

export interface ExtractDocumentOptions {
  /** Run OCR for images and scanned PDF pages. Defaults to true. */
  ocr?: boolean
  signal?: AbortSignal
}

export class UnsupportedDocumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedDocumentError'
  }
}

export async function extractDocument(
  input: ExtractDocumentInput,
  options: ExtractDocumentOptions = {},
): Promise<ExtractedDocument> {
  if (input.bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new UnsupportedDocumentError(
      `the file is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB`,
    )
  }
  const format = detectDocumentFormat(input)
  const claimed = normalizeMediaType(input.mediaType)
  const mediaType =
    claimed !== 'application/octet-stream'
      ? claimed
      : (sniffImageMediaType(input.bytes) ?? mediaTypeForName(input.name))
  const base = { format, mediaType, notes: [] as string[] }
  const notNeeded: OcrReport = { status: 'not-needed' }

  switch (format) {
    case 'pdf':
      return { ...base, ...(await extractPdf(input, options, base.notes)) }
    case 'image':
      return { ...base, ...(await extractImage(input, options)) }
    case 'docx': {
      const result = await extractDocx(input.bytes)
      return { ...base, text: result.text, ocr: notNeeded }
    }
    case 'xlsx': {
      const result = await extractXlsx(input.bytes)
      return {
        ...base,
        text: result.text,
        formulas: result.formulas,
        pageCount: result.parts,
        ocr: notNeeded,
      }
    }
    case 'pptx': {
      const result = await extractPptx(input.bytes)
      return {
        ...base,
        text: result.text,
        pageCount: result.parts,
        ocr: notNeeded,
      }
    }
    case 'html':
      return {
        ...base,
        text: htmlToText(decodeText(input.bytes)),
        ocr: notNeeded,
      }
    case 'json':
      return {
        ...base,
        text: prettyJson(decodeText(input.bytes)),
        ocr: notNeeded,
      }
    case 'csv':
    case 'markdown':
    case 'text':
      return {
        ...base,
        text: decodeText(input.bytes).replace(/\r\n?/g, '\n'),
        ocr: notNeeded,
      }
    default:
      throw new UnsupportedDocumentError(
        unsupportedReason(input.name, mediaType),
      )
  }
}

function unsupportedReason(name: string, mediaType: string): string {
  const ext = extname(name).toLowerCase()
  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') {
    return `legacy Office ${ext} files cannot be read; save it as ${ext}x`
  }
  return `this file type (${mediaType}) cannot be read`
}

/** Minified JSON is pretty-printed so line-based pagination has lines to page through. */
function prettyJson(text: string): string {
  if (text.length > 5 * 1024 * 1024 || text.trim().split('\n').length > 3) {
    return text
  }
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

/** Lists the filled-in form values under the text of their page. */
function addFormValues(
  pages: string[],
  form: PdfFormValues,
  notes: string[],
): void {
  for (const [index, lines] of form.pages.entries()) {
    if (lines.length === 0) continue
    pages[index] = `${pages[index] ?? ''}\n\nForm fields:\n${lines.join('\n')}`
  }
  notes.push(
    `This PDF is a form. Its filled-in values are listed under "Form fields"; ${form.empty} of ${form.total} fields are empty or not ticked.`,
  )
}

/**
 * Whichever reading has more to say; a stray page number in the text layer
 * must not shadow a full OCR'd page.
 */
function longerText(layerText: string, ocrText: string): string {
  return ocrText.trim().length > layerText.trim().length ? ocrText : layerText
}

/** A shorter line of a scan is kept even if its text is also in the stamp. */
const STAMP_LINE_MIN_CHARS = 12

/**
 * The exact text of a stamp stays, followed by what OCR read on the page
 * besides it.
 */
function addScanText(stamp: string, scan: string): string {
  const known = lettersAndDigits(stamp)
  const rest = scan.split('\n').filter((line) => {
    const text = lettersAndDigits(line)
    return text.length < STAMP_LINE_MIN_CHARS || !known.includes(text)
  })
  return [stamp, ...(rest.length > 0 ? [rest.join('\n')] : [])].join('\n\n')
}

/** For comparing with OCR text, which mixes up l, I and 1 or O and 0. */
function lettersAndDigits(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/[il]/g, '1')
    .replace(/o/g, '0')
}

async function extractPdf(
  input: ExtractDocumentInput,
  options: ExtractDocumentOptions,
  notes: string[],
): Promise<Pick<ExtractedDocument, 'text' | 'pageCount' | 'ocr'>> {
  const layer = await readPdfTextLayer(input.bytes, {
    // One more than OCR takes, to know whether there are too many.
    maxStampedScans: MAX_OCR_PDF_PAGES + 1,
    signal: options.signal,
  })
  // Pages without any text come first, in case there are too many for OCR.
  const scanned = [...findScannedPages(layer.pages), ...layer.stampedScans]
  const count =
    layer.stampedScans.length > MAX_OCR_PDF_PAGES
      ? `at least ${scanned.length}`
      : `${scanned.length}`
  const pages = [...layer.pages]
  let ocr: OcrReport = { status: 'not-needed' }

  if (scanned.length > 0) {
    if (options.ocr === false) {
      ocr = { status: 'unavailable', detail: 'OCR was not requested' }
    } else {
      const targets = scanned.slice(0, MAX_OCR_PDF_PAGES).sort((a, b) => a - b)
      if (scanned.length > targets.length) {
        notes.push(
          `${count} pages have no text layer or are scans with only a stamp; OCR covered ${targets.length} of them (safety cap of ${MAX_OCR_PDF_PAGES} pages).`,
        )
      }
      try {
        const result = await withFileOnDisk(input, (path) =>
          ocrPdfPages(path, targets, { signal: options.signal }),
        )
        for (const { page, text } of result.pages) {
          const layerText = pages[page] ?? ''
          pages[page] = layer.stampedScans.includes(page)
            ? addScanText(layerText, text)
            : longerText(layerText, text)
        }
        ocr = {
          status: 'used',
          engine: result.engine,
          pages: result.pages.map((page) => page.page + 1),
        }
      } catch (error) {
        if (isAbort(error)) throw error
        ocr = ocrFailure(error)
      }
    }
    if (ocr.status !== 'used') {
      notes.push(
        `${count} of ${layer.pageCount} pages have no text layer or are scans with only a stamp, and could not be OCR'd (${ocr.detail ?? ocr.status}).`,
      )
    }
  }

  // Added after OCR, so a scanned page with form fields is still OCR'd.
  if (layer.form) addFormValues(pages, layer.form, notes)

  const text =
    pages.length <= 1
      ? (pages[0] ?? '')
      : pages
          .map((page, index) => `--- Page ${index + 1} ---\n${page}`)
          .join('\n\n')
  return { text: normalizeWhitespace(text), pageCount: layer.pageCount, ocr }
}

async function extractImage(
  input: ExtractDocumentInput,
  options: ExtractDocumentOptions,
): Promise<Pick<ExtractedDocument, 'text' | 'image' | 'ocr'>> {
  let image = readImageDimensions(input.bytes)
  if (options.ocr === false) {
    return {
      text: '',
      image,
      ocr: { status: 'unavailable', detail: 'OCR was not requested' },
    }
  }
  try {
    const result = await withFileOnDisk(input, (path) =>
      ocrImageFile(path, { signal: options.signal }),
    )
    const page = result.pages[0]
    if (!image && page?.width && page.height) {
      image = { width: page.width, height: page.height }
    }
    return {
      text: page?.text ?? '',
      image,
      ocr: { status: 'used', engine: result.engine },
    }
  } catch (error) {
    if (isAbort(error)) throw error
    return { text: '', image, ocr: ocrFailure(error) }
  }
}

function ocrFailure(error: unknown): OcrReport {
  if (error instanceof OcrUnavailableError) {
    return { status: 'unavailable', detail: error.message }
  }
  return {
    status: 'failed',
    detail: error instanceof Error ? error.message : String(error),
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * OCR engines read files, not buffers. Bytes that did not come from disk are
 * written to a private temp directory (0700/0600) and removed afterwards, so
 * attachment contents never linger on disk.
 */
async function withFileOnDisk<T>(
  input: ExtractDocumentInput,
  run: (path: string) => Promise<T>,
): Promise<T> {
  if (input.sourcePath) return await run(input.sourcePath)
  const dir = await makePrivateFolder(join(tmpdir(), 'roo-ocr-'))
  try {
    const ext = extname(input.name)
      .toLowerCase()
      .replace(/[^.a-z0-9]/g, '')
    const path = join(dir, `${randomUUID()}${ext || ''}`)
    await writeFile(path, input.bytes, { mode: 0o600 })
    return await run(path)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
