import { readFile } from 'node:fs/promises'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { describeDocument, loadDocument } from './document-read'
import {
  abortableDelay,
  defineTool,
  errorResult,
  type ToolContext,
  textResult,
  throwIfAborted,
} from './framework'
import { writeTempToolOutputBinaryFile } from './output-file'
import { ownFile } from './own-file'
import { answerDialogsOnOwnTab } from './page-ui-notes'
import { guardedFetch, readBody, type StallWatch } from './stall-guard'
import { watchTabDownloads } from './tab-downloads'
import { wrapUntrusted } from './trust-boundary'
import { evaluateValue } from './web-read/page-access'

/**
 * `pdf_read`: a PDF on the web as text, fetched with the user's browser
 * session.
 *
 *   open PDF tab / PDF link on a page / bare URL
 *        -> fetch() inside a page of that site (cookies as the site sees them);
 *           a file of Roo's own (own-file.ts) is read from disk instead
 *        -> bytes saved as a tool output file
 *        -> documents/extract (text layer, OCR for scanned pages)
 *
 * The saved file is granted to the caller, so long documents continue with
 * `document_read` at the returned offset, which reuses the cached extraction.
 */

export const PDF_READ_LIMITS = {
  /** Largest PDF fetched; base64 through CDP roughly doubles its footprint. */
  MAX_BYTES: 25 * 1024 * 1024,
  DEFAULT_INLINE_CHARS: 12_000,
  MAX_INLINE_CHARS: 50_000,
  /** How long a background tab may take to open the PDF or its site. */
  LOAD_TIMEOUT_MS: 15_000,
} as const

interface FetchedBytes {
  ok: boolean
  status: number
  contentType: string
  size: number
  base64?: string
  finalUrl?: string
  error?: string
}

/** fetch() + base64 inside the page, refusing bodies over the byte cap. */
function fetchBytesExpression(url: string): string {
  const max = PDF_READ_LIMITS.MAX_BYTES
  return `(async () => {
    try {
      const response = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
      const contentType = response.headers.get('content-type') || '';
      const declared = Number(response.headers.get('content-length') || 0);
      if (declared > ${max}) {
        return { ok: false, status: response.status, contentType, size: declared, error: 'too large' };
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > ${max}) {
        return { ok: false, status: response.status, contentType, size: bytes.length, error: 'too large' };
      }
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return { ok: response.ok, status: response.status, contentType, size: bytes.length, base64: btoa(binary), finalUrl: response.url };
    } catch (error) {
      return { ok: false, status: 0, contentType: '', size: 0, error: String((error && error.message) || error) };
    }
  })()`
}

/** True when the bytes start like a PDF (the header may follow some junk). */
export function looksLikePdf(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1')
  return head.includes('%PDF-')
}

async function waitForLoad(
  session: ProtocolApi,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + PDF_READ_LIMITS.LOAD_TIMEOUT_MS
  while (Date.now() < deadline) {
    const state = await evaluateValue<string>(
      session,
      'document.readyState',
    ).catch(() => 'loading')
    if (state === 'complete') return
    await abortableDelay(200, signal)
  }
}

function describeFailure(fetched: FetchedBytes): string {
  if (fetched.error === 'too large') {
    return `the PDF is ${(fetched.size / 1024 / 1024).toFixed(1)} MB; pdf_read handles up to ${PDF_READ_LIMITS.MAX_BYTES / 1024 / 1024} MB (use download, then document_read)`
  }
  if (fetched.error) return fetched.error
  return `HTTP ${fetched.status}`
}

interface PdfBytes {
  bytes: Uint8Array
  sourceUrl: string
  notes: string[]
}

async function fetchInPage(
  session: ProtocolApi,
  url: string,
): Promise<FetchedBytes> {
  const own = await ownFile(url)
  if (!own) {
    return evaluateValue<FetchedBytes>(session, fetchBytesExpression(url))
  }
  const found = { status: 200, contentType: '', size: own.size }
  if (own.size > PDF_READ_LIMITS.MAX_BYTES) {
    return { ok: false, ...found, error: 'too large' }
  }
  const base64 = (await readFile(own.path)).toString('base64')
  return { ok: true, ...found, base64 }
}

function bytesOf(fetched: FetchedBytes): Uint8Array | undefined {
  if (!fetched.ok || !fetched.base64) return undefined
  return new Uint8Array(Buffer.from(fetched.base64, 'base64'))
}

/** Fetches `url` (or the page's own document) inside an open page. */
export async function fromOpenPage(
  ctx: ToolContext,
  page: number,
  url: string | undefined,
): Promise<PdfBytes> {
  const { session } = await ctx.session.pages.getSession(page)
  const target =
    url ??
    (await ctx.session.pages.refresh(page))?.url ??
    ctx.session.pages.getInfo(page)?.url
  if (!target || !/^https?:/i.test(target)) {
    throw new Error(
      `page ${page} is not showing an http(s) document; pass the PDF's url.`,
    )
  }
  const fetched = await fetchInPage(session, target)
  const bytes = bytesOf(fetched)
  if (!bytes) {
    throw new Error(`could not fetch ${target}: ${describeFailure(fetched)}`)
  }
  return { bytes, sourceUrl: fetched.finalUrl || target, notes: [] }
}

/**
 * Opens the PDF in a background tab so the request carries the user's
 * cookies. A PDF served as an attachment never renders in a tab; it is then
 * fetched from the site's front page, same-origin, and finally without the
 * browser session as a last resort for public files.
 */
async function fromUrl(ctx: ToolContext, url: string): Promise<PdfBytes> {
  const notes: string[] = []
  const pageId = await ctx.session.pages.newPage('about:blank', {
    background: true,
    windowId: ctx.defaultWindowId,
    tabGroupId: ctx.defaultTabGroupId,
  })
  let lastFailure = ''
  // Nobody sees this background tab: answer any dialog so reads don't freeze.
  const releaseDialogs = answerDialogsOnOwnTab(ctx.session, pageId)
  let stopWatchingDownloads: (immediate?: boolean) => Promise<void> =
    async () => {}
  try {
    const { session } = await ctx.session.pages.getSession(pageId)
    stopWatchingDownloads = await watchTabDownloads(ctx.session, pageId)
    const navigation = await session.Page.navigate({ url })
    if (navigation.isDownload || navigation.errorText) {
      await session.Page.navigate({ url: `${new URL(url).origin}/` })
    }
    await waitForLoad(session, ctx.signal)
    throwIfAborted(ctx.signal)
    // After a redirect the tab is on the new site, where fetching the old
    // link again would be cross-site and lose that site's cookies.
    const finalUrl = await evaluateValue<string>(
      session,
      'location.href',
    ).catch(() => undefined)
    const candidates: string[] = []
    if (finalUrl && /^https?:/i.test(finalUrl) && finalUrl !== url) {
      candidates.push(finalUrl)
    }
    candidates.push(url)
    let fallback: PdfBytes | undefined
    for (const candidate of candidates) {
      const fetched = await fetchInPage(session, candidate)
      if (fetched.error === 'too large') {
        throw new Error(describeFailure(fetched))
      }
      const bytes = bytesOf(fetched)
      if (!bytes) {
        lastFailure = describeFailure(fetched)
        continue
      }
      const result = { bytes, sourceUrl: fetched.finalUrl || candidate, notes }
      if (looksLikePdf(bytes)) return result
      fallback ??= result
    }
    if (fallback) return fallback
  } finally {
    const stopping = stopWatchingDownloads(Boolean(ctx.signal?.aborted))
    releaseDialogs()
    await ctx.session.pages.close(pageId).catch(() => {})
    await stopping
  }

  const { response, watch } = await guardedFetch(url, {}, ctx.signal)
  if (!response.ok) {
    watch.dispose()
    await response.body?.cancel().catch(() => {})
    throw new Error(
      `could not fetch ${url}: ${lastFailure || `HTTP ${response.status}`}`,
    )
  }
  const bytes = await readCapped(response, PDF_READ_LIMITS.MAX_BYTES, watch)
  if (!bytes) {
    throw new Error(
      describeFailure({
        ok: false,
        status: response.status,
        contentType: '',
        size: Number(response.headers.get('content-length') ?? 0),
        error: 'too large',
      }),
    )
  }
  notes.push(
    `Fetched without the browser session (in-browser fetch failed: ${lastFailure}); a sign-in-only PDF needs its tab open (pass page).`,
  )
  return { bytes, sourceUrl: response.url || url, notes }
}

/**
 * The body, or undefined as soon as it grows past `max` bytes. A server that
 * goes silent ends it with FetchStalledError (stall-guard.ts).
 */
async function readCapped(
  response: Response,
  max: number,
  watch: StallWatch,
): Promise<Uint8Array | undefined> {
  try {
    if (Number(response.headers.get('content-length') ?? 0) > max) {
      await response.body?.cancel().catch(() => {})
      return undefined
    }
    return await readBody(response, watch, max)
  } finally {
    watch.dispose()
  }
}

export const pdf_read = defineTool({
  name: 'pdf_read',
  description:
    "Read a PDF from the web as text, using the user's signed-in browser session: pass `page` for a tab showing a PDF, `url` for a PDF link (opened in a background tab and closed after), or both to fetch `url` from that page's site. Scanned pages are OCR'd. Returns the start of the text and a saved file path; continue a long PDF with document_read(path, offset).",
  input: z
    .object({
      page: z
        .number()
        .int()
        .optional()
        .describe('Page id of a tab showing the PDF, or of the site it is on.'),
      url: z.string().url().optional().describe('http(s) URL of the PDF.'),
      maxChars: z
        .number()
        .int()
        .min(1_000)
        .max(PDF_READ_LIMITS.MAX_INLINE_CHARS)
        .default(PDF_READ_LIMITS.DEFAULT_INLINE_CHARS)
        .describe('Inline character budget for the first chunk of text.'),
    })
    .strict(),
  annotations: {
    title: 'Read PDF from tab or URL',
    readOnlyHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    if (args.page === undefined && args.url === undefined) {
      return errorResult('pdf_read: give page, url, or both.')
    }
    if (args.url && !/^https?:\/\//i.test(args.url)) {
      return errorResult('pdf_read: only http(s) URLs can be read.')
    }

    const fetched =
      args.page !== undefined
        ? await fromOpenPage(ctx, args.page, args.url)
        : await fromUrl(ctx, args.url as string)
    if (!looksLikePdf(fetched.bytes)) {
      return errorResult(
        `pdf_read: ${fetched.sourceUrl} did not return a PDF (it may be a viewer or a sign-in page). Use web_read for HTML pages, or open the PDF itself and pass its page.`,
      )
    }

    const path = await writeTempToolOutputBinaryFile({
      toolName: 'pdf_read',
      extension: 'pdf',
      content: fetched.bytes,
    })
    const loaded = await loadDocument(path, ctx.signal).catch(
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${message} The file was saved to: ${path}`)
      },
    )
    const { lines } = loaded
    const totalLines = loaded.document.text.trim() ? lines.length : 0

    const selected: string[] = []
    let chars = 0
    for (const line of lines.slice(0, totalLines)) {
      if (selected.length > 0 && chars + line.length + 1 > args.maxChars) break
      selected.push(line)
      chars += line.length + 1
    }
    const nextOffset =
      selected.length < totalLines ? selected.length + 1 : undefined

    const header = [
      `Source: ${fetched.sourceUrl}`,
      `Saved: ${path}`,
      describeDocument(loaded),
      ...fetched.notes.map((note) => `Note: ${note}`),
      ...loaded.document.notes.map((note) => `Note: ${note}`),
    ]
    if (totalLines === 0) {
      header.push('The PDF contains no extractable text.')
    } else {
      header.push(
        `Lines 1-${selected.length} of ${totalLines}${nextOffset ? ` (continue with document_read path="${path}" offset=${nextOffset})` : ''}`,
      )
    }
    const body = totalLines
      ? `\n\n${wrapUntrusted(selected.join('\n'), fetched.sourceUrl)}`
      : ''
    return textResult(`${header.join('\n')}${body}`, {
      url: fetched.sourceUrl,
      path,
      bytes: fetched.bytes.byteLength,
      ...(loaded.document.pageCount !== undefined && {
        pageCount: loaded.document.pageCount,
      }),
      ocr: loaded.document.ocr,
      totalLines,
      ...(nextOffset !== undefined && { nextOffset }),
    })
  },
})
