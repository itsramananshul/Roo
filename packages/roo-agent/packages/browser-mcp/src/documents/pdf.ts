/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PDF text layer extraction. Scanned pages are detected here (a page whose
 * text layer is empty or nearly so) and handed to OCR by the caller. Values
 * filled into a form are not part of the text layer and are read separately.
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
): Promise<PdfTextLayer> {
  // pdf.js may transfer (detach) the buffer it is given; hand it a copy so
  // the caller's bytes stay usable for OCR or a retry.
  const pdf = await getDocumentProxy(new Uint8Array(bytes))
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false })
    const pages = (Array.isArray(text) ? text : [String(text)]).map((page) =>
      normalizeWhitespace(String(page)),
    )
    const form = await readFormValues(pdf, totalPages)
    return { pageCount: totalPages, pages, ...(form && { form }) }
  } finally {
    await pdf.loadingTask.destroy().catch(() => {})
  }
}

async function readFormValues(
  pdf: Awaited<ReturnType<typeof getDocumentProxy>>,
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
    if (text.replace(/\s+/g, '').length < SCANNED_PAGE_MAX_CHARS) {
      scanned.push(index)
    }
  }
  return scanned
}
