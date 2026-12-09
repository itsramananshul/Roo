/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PDF text layer extraction. Scanned pages are detected here (a page whose
 * text layer is empty or nearly so) and handed to OCR by the caller.
 */

import { extractText, getDocumentProxy } from 'unpdf'
import { normalizeWhitespace } from './text'

/**
 * A page with fewer non-whitespace characters than this in its text layer is
 * treated as scanned. Scans often carry a stray page number or a producer
 * stamp, so "zero" would miss them; a real text page has far more than this.
 */
export const SCANNED_PAGE_MAX_CHARS = 24

export interface PdfTextLayer {
  pageCount: number
  /** Text per page, in order. */
  pages: string[]
}

export async function readPdfTextLayer(
  bytes: Uint8Array,
): Promise<PdfTextLayer> {
  // pdf.js may transfer (detach) the buffer it is given; hand it a copy so
  // the caller's bytes stay usable for OCR or a retry.
  const pdf = await getDocumentProxy(new Uint8Array(bytes))
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false })
    const pages = (Array.isArray(text) ? text : [String(text)]).map((page) =>
      normalizeWhitespace(String(page)),
    )
    return { pageCount: totalPages, pages }
  } finally {
    await pdf.loadingTask.destroy().catch(() => {})
  }
}

/** Zero-based indexes of pages whose text layer looks empty. */
export function findScannedPages(pages: readonly string[]): number[] {
  const scanned: number[] = []
  for (const [index, text] of pages.entries()) {
    if (text.replace(/\s+/g, '').length < SCANNED_PAGE_MAX_CHARS) {
      scanned.push(index)
    }
  }
  return scanned
}
