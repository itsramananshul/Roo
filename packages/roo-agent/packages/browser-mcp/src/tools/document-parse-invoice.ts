import { basename } from 'node:path'
import { z } from 'zod/v4'
import { parseInvoiceText } from '../documents/invoice'
import { withoutFormulas } from '../documents/xlsx-formulas'
import { describeDocument, loadDocument } from './document-read'
import { defineTool, errorResult, textResult } from './framework'
import { wrapUntrusted } from './trust-boundary'

/**
 * `document_parse_invoice`: heuristic invoice fields from a document or text.
 *
 * The parser is a first pass (documents/invoice.ts). The result always ships
 * with an excerpt of the raw text and arithmetic checks so the model can
 * confirm each field before relying on it; fields that were not found are
 * listed in `missing` rather than filled with defaults.
 */

const EXCERPT_HEAD_CHARS = 3_000
const EXCERPT_TAIL_CHARS = 1_500
const MAX_TEXT_CHARS = 200_000

function excerptOf(text: string): string {
  if (text.length <= EXCERPT_HEAD_CHARS + EXCERPT_TAIL_CHARS) return text
  return `${text.slice(0, EXCERPT_HEAD_CHARS)}\n[... ${text.length - EXCERPT_HEAD_CHARS - EXCERPT_TAIL_CHARS} characters omitted ...]\n${text.slice(-EXCERPT_TAIL_CHARS)}`
}

export const document_parse_invoice = defineTool({
  name: 'document_parse_invoice',
  description:
    'Extract invoice fields (vendor, invoice number, issue and due dates, currency, subtotal, tax, total, and line items when tabular) from an invoice file or from text. Accepts the same files as `document_read` (PDF incl. scanned, DOCX, XLSX, images via OCR, ...). Heuristic: returns JSON plus a raw-text excerpt and arithmetic checks; verify fields against the excerpt before using them. Fields that were not found are listed in `missing`.',
  input: z
    .object({
      path: z
        .string()
        .min(1)
        .optional()
        .describe('Invoice file path, under the same rules as document_read.'),
      text: z
        .string()
        .min(1)
        .max(MAX_TEXT_CHARS)
        .optional()
        .describe(
          'Invoice text, when it is already in hand (e.g. from a page read).',
        ),
    })
    .strict(),
  annotations: {
    title: 'Parse invoice',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    if ((args.path === undefined) === (args.text === undefined)) {
      return errorResult(
        'document_parse_invoice: provide exactly one of `path` or `text`.',
      )
    }
    let text: string
    let source: string
    let description: string | undefined
    let formulas: ReadonlySet<string> | undefined
    if (args.path !== undefined) {
      const loaded = await loadDocument(args.path, ctx.signal)
      text = loaded.document.text
      formulas = loaded.document.formulas
      source = loaded.file.path
      description = describeDocument(loaded)
      if (!text.trim()) {
        return errorResult(
          `document_parse_invoice: no text could be read from ${basename(source)} (${description}).`,
        )
      }
    } else {
      text = args.text ?? ''
      source = 'text'
    }

    const invoice = parseInvoiceText(
      withoutFormulas(text.slice(0, MAX_TEXT_CHARS), formulas),
    )
    const excerpt = excerptOf(text)
    const summary = [
      `Invoice fields from ${source}${description ? ` (${description})` : ''}:`,
      JSON.stringify(invoice, null, 2),
      invoice.missing.length
        ? `Not found: ${invoice.missing.join(', ')}.`
        : 'All fields found.',
      'Heuristic extraction: confirm values against the raw text below.',
      '',
      wrapUntrusted(excerpt, `invoice:${basename(source)}`),
    ].join('\n')
    return textResult(summary, {
      source,
      invoice,
      excerpt,
    })
  },
})
