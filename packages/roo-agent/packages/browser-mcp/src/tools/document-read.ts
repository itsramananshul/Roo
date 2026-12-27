import { basename } from 'node:path'
import { z } from 'zod/v4'
import {
  type ExtractedDocument,
  extractDocument,
  MAX_DOCUMENT_BYTES,
} from '../documents/extract'
import {
  type ReadableDocumentPath,
  readDocumentFile,
  resolveReadableDocumentPath,
} from '../documents/read-policy'
import { withLineBreaks } from '../documents/tables'
import { defineTool, textResult } from './framework'
import { wrapUntrusted } from './trust-boundary'

/**
 * `document_read`: any local document as text, paginated by line.
 *
 * Extraction (and OCR in particular) is the expensive part, and a model
 * paging through a long PDF calls this repeatedly, so extracted text is
 * cached per (path, size, mtime). Which paths are readable is decided by
 * documents/read-policy.ts, never here.
 */

const DEFAULT_LIMIT = 500
const MAX_LIMIT = 2000
/** Characters per call, matching filesystem_read's response budget. */
const MAX_RESPONSE_CHARS = 15_000
/** Longer lines are wrapped so one minified line cannot stall pagination. */
const MAX_LINE_CHARS = 2_000
const CACHE_ENTRIES = 8

export interface LoadedDocument {
  file: ReadableDocumentPath
  document: ExtractedDocument
  lines: string[]
}

interface SharedLoad {
  promise: Promise<LoadedDocument>
  controller: AbortController
  waiters: number
  settled: boolean
}

const cache = new Map<string, SharedLoad>()

/** Resolves a path under the read policy and extracts it, reusing a cached extraction when the file is unchanged. */
export async function loadDocument(
  inputPath: string,
  signal?: AbortSignal,
): Promise<LoadedDocument> {
  signal?.throwIfAborted()
  const file = await resolveReadableDocumentPath(inputPath)
  signal?.throwIfAborted()
  if (file.size > MAX_DOCUMENT_BYTES) {
    throw new Error(
      `The file is ${(file.size / 1024 / 1024).toFixed(1)} MB; the reader handles up to ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB.`,
    )
  }
  const key = `${file.path}\0${file.size}\0${file.mtimeMs}`
  let entry = cache.get(key)
  if (entry) {
    // Refresh recency for the LRU.
    cache.delete(key)
    cache.set(key, entry)
  } else {
    const controller = new AbortController()
    const promise = (async () => {
      const bytes = new Uint8Array(await readDocumentFile(file.path))
      const document = await extractDocument(
        {
          bytes,
          name: basename(file.path),
          sourcePath: file.path,
        },
        { signal: controller.signal },
      )
      return {
        file,
        document,
        lines: splitLines(withLineBreaks(document.text)),
      }
    })()
    const shared: SharedLoad = {
      promise,
      controller,
      waiters: 0,
      settled: false,
    }
    entry = shared
    cache.set(key, shared)
    // A failed or cancelled extraction must not be served from the cache.
    promise.then(
      () => {
        shared.settled = true
      },
      () => {
        shared.settled = true
        if (cache.get(key) === shared) cache.delete(key)
      },
    )
    while (cache.size > CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }
  return await waitForCaller(key, entry, signal)
}

/**
 * Lets one caller stop waiting without cancelling work shared by other callers;
 * once the last waiter stops, the shared extraction stops too.
 */
function waitForCaller(
  key: string,
  entry: SharedLoad,
  signal?: AbortSignal,
): Promise<LoadedDocument> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  entry.waiters++
  const leave = (aborted: boolean) => {
    entry.waiters--
    if (aborted && entry.waiters === 0 && !entry.settled) {
      if (cache.get(key) === entry) cache.delete(key)
      entry.controller.abort()
    }
  }
  if (!signal) {
    return entry.promise.finally(() => leave(false))
  }
  return new Promise<LoadedDocument>((resolve, reject) => {
    let finished = false
    const abort = () => {
      if (finished) return
      finished = true
      leave(true)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    entry.promise.then(
      (value) => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', abort)
        leave(false)
        resolve(value)
      },
      (error) => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', abort)
        leave(false)
        reject(error)
      },
    )
  })
}

function splitLines(text: string): string[] {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    if (line.length <= MAX_LINE_CHARS) {
      lines.push(line)
      continue
    }
    for (let start = 0; start < line.length; start += MAX_LINE_CHARS) {
      lines.push(line.slice(start, start + MAX_LINE_CHARS))
    }
  }
  return lines
}

/** One-line description of how the text was obtained, for the model. */
export function describeDocument(loaded: LoadedDocument): string {
  const { document } = loaded
  const parts = [document.format.toUpperCase(), document.mediaType]
  if (document.pageCount !== undefined) {
    const unit =
      document.format === 'pptx'
        ? 'slides'
        : document.format === 'xlsx'
          ? 'sheets'
          : 'pages'
    parts.push(`${document.pageCount} ${unit}`)
  }
  if (document.image) {
    parts.push(`${document.image.width}x${document.image.height} px`)
  }
  if (document.ocr.status === 'used') {
    parts.push(
      document.ocr.pages?.length
        ? `OCR (${document.ocr.engine}) on pages ${document.ocr.pages.join(', ')}`
        : `OCR (${document.ocr.engine})`,
    )
  } else if (document.ocr.status !== 'not-needed') {
    parts.push(
      `OCR ${document.ocr.status}: ${document.ocr.detail ?? ''}`.trim(),
    )
  }
  return parts.join(' · ')
}

export const document_read = defineTool({
  name: 'document_read',
  description:
    "Read a local file as text: PDF (scanned pages are OCR'd), Word .docx, Excel .xlsx, PowerPoint .pptx, CSV, Markdown, plain text, JSON, HTML, and images (text via OCR, plus dimensions). Pass an absolute path, e.g. one returned by `download`, `pdf` or `document_pdf`. In a chat turn, files in the selected workspace (relative paths allowed) and the Downloads folder are readable too. Long documents are paginated by line: pass `offset` from the previous result to continue.",
  input: z
    .object({
      path: z
        .string()
        .min(1)
        .describe(
          'Absolute file path (or a path relative to the selected workspace).',
        ),
      offset: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('First line to return, 1-based. Default 1.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LIMIT)
        .optional()
        .describe(`Maximum lines to return. Default ${DEFAULT_LIMIT}.`),
    })
    .strict(),
  annotations: {
    title: 'Read document',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    const loaded = await loadDocument(args.path, ctx.signal)
    const { document, lines } = loaded
    const totalLines = document.text.trim() ? lines.length : 0
    const start = (args.offset ?? 1) - 1
    const limit = args.limit ?? DEFAULT_LIMIT

    const selected: string[] = []
    let chars = 0
    for (
      let index = start;
      index < totalLines && selected.length < limit;
      index++
    ) {
      const line = lines[index] ?? ''
      if (selected.length > 0 && chars + line.length + 1 > MAX_RESPONSE_CHARS) {
        break
      }
      selected.push(line)
      chars += line.length + 1
    }
    const end = start + selected.length
    const nextOffset = end < totalLines ? end + 1 : undefined

    const header = [`File: ${loaded.file.path}`, describeDocument(loaded)]
    for (const note of document.notes) header.push(`Note: ${note}`)
    let body: string
    if (totalLines === 0) {
      body =
        document.format === 'image'
          ? document.ocr.status === 'used'
            ? 'No text was found in the image.'
            : `The image text could not be read: ${document.ocr.detail ?? 'OCR unavailable'}.`
          : 'The document contains no extractable text.'
    } else if (start >= totalLines) {
      body = `The document has ${totalLines} lines; offset ${args.offset} is past the end.`
    } else {
      header.push(
        `Lines ${start + 1}-${end} of ${totalLines}${nextOffset ? ` (continue with offset=${nextOffset})` : ''}`,
      )
      body = wrapUntrusted(
        selected.join('\n'),
        `file:${basename(loaded.file.path)}`,
      )
    }

    return textResult(`${header.join('\n')}\n\n${body}`, {
      path: loaded.file.path,
      location: loaded.file.root,
      format: document.format,
      mediaType: document.mediaType,
      ...(document.pageCount !== undefined && {
        pageCount: document.pageCount,
      }),
      ...(document.image && { image: document.image }),
      ocr: document.ocr,
      totalLines,
      ...(totalLines > 0 &&
        start < totalLines && {
          startLine: start + 1,
          endLine: end,
        }),
      ...(nextOffset !== undefined && { nextOffset }),
    })
  },
})
