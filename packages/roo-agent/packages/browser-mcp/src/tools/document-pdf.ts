import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { z } from 'zod/v4'
import { defineTool, type ToolContext, textResult } from './framework'
import { writeNamedToolOutputFile } from './output-file'
import { answerDialogsOnOwnTab } from './page-ui-notes'

/**
 * Builds a PDF from HTML the agent writes, as opposed to `pdf`, which prints a
 * page the browser is already on. Rendering goes through a throwaway background
 * tab so Chromium does the layout: the HTML can use any CSS the browser
 * supports, and the tab is closed before the tool returns.
 */

const PAPER_SIZES = {
  a4: { width: 8.27, height: 11.69 },
  letter: { width: 8.5, height: 11 },
  legal: { width: 8.5, height: 14 },
} as const

const RENDER_SETTLE_TIMEOUT_MS = 8000

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"]/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[
        char as '&' | '<' | '>' | '"'
      ] ?? char,
  )
}

/** Accepts a full document or a body fragment, so small documents stay short to write. */
function ensureHtmlDocument(html: string, title: string): string {
  const trimmed = html.trim()
  if (/<html[\s>]/i.test(trimmed)) return trimmed
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.5; color: #111; margin: 0; }
  h1, h2, h3 { line-height: 1.25; }
  table { border-collapse: collapse; }
  th, td { border: 1px solid #ccc; padding: 6px 8px; text-align: left; }
</style>
</head>
<body>
${trimmed}
</body>
</html>`
}

/**
 * Waits for the whole document, web fonts and in-flight images before
 * printing. Chromium prints whatever has loaded at the moment of the call, so
 * a logo that is still fetching would otherwise be a blank box in the PDF, and
 * everything after a script that is still fetching would be missing. Capped
 * because an unreachable host must not stall the tool.
 */
async function waitForRender(session: ProtocolApi): Promise<void> {
  const settled = session.Runtime.evaluate({
    expression: `(async () => {
      if (document.readyState !== 'complete') {
        await new Promise((done) => {
          document.addEventListener('readystatechange', () => {
            // The page's own load handlers run right after 'complete'.
            if (document.readyState === 'complete') setTimeout(done, 0)
          })
        })
      }
      const pending = [...document.images]
        .filter((image) => !image.complete)
        .map((image) => new Promise((done) => {
          image.addEventListener('load', done, { once: true })
          image.addEventListener('error', done, { once: true })
        }))
      await Promise.all([document.fonts.ready, ...pending]).catch(() => {})
      return true
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, RENDER_SETTLE_TIMEOUT_MS)
    }),
  ])
  if (timer) clearTimeout(timer)
}

/**
 * Prints `html` (a full document) to PDF in a throwaway background tab and
 * closes the tab. Shared with tools that export their own documents (video
 * slides).
 */
export async function renderHtmlToPdf(
  ctx: Pick<ToolContext, 'session' | 'defaultWindowId'>,
  html: string,
  options: {
    paperSize: keyof typeof PAPER_SIZES
    landscape?: boolean
    printBackground?: boolean
  },
): Promise<Uint8Array> {
  const paper = PAPER_SIZES[options.paperSize]
  const pageId = await ctx.session.pages.newPage('about:blank', {
    background: true,
    ...(ctx.defaultWindowId !== undefined && {
      windowId: ctx.defaultWindowId,
    }),
  })
  // Nobody sees this background tab: answer any dialog so rendering is not blocked.
  const releaseDialogs = answerDialogsOnOwnTab(ctx.session, pageId)
  try {
    const { session } = await ctx.session.pages.getSession(pageId)
    const frameTree = await session.Page.getFrameTree()
    await session.Page.setDocumentContent({
      frameId: frameTree.frameTree.frame.id,
      html,
    })
    await waitForRender(session)
    const { data } = await session.Page.printToPDF({
      landscape: options.landscape ?? false,
      printBackground: options.printBackground ?? true,
      // Always the upright size: Chromium turns it itself for landscape.
      paperWidth: paper.width,
      paperHeight: paper.height,
      preferCSSPageSize: false,
    })
    return new Uint8Array(Buffer.from(data, 'base64'))
  } finally {
    releaseDialogs()
    // The tab exists only for this render; leaving it behind would litter the
    // user's window with blank tabs.
    await ctx.session.pages.close(pageId).catch(() => {})
  }
}

export const document_pdf = defineTool({
  name: 'document_pdf',
  description:
    'Create a PDF document from HTML you write and save it as a file, returning its path. Use for reports, invoices, resumes, letters and one-pagers; include your own CSS, and images must be absolute URLs. To save a page the browser is already on, use pdf instead.',
  input: z
    .object({
      html: z
        .string()
        .min(1)
        .describe(
          'The document as HTML: either a full document or a body fragment (a basic stylesheet is added).',
        ),
      filename: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'File name without the extension, e.g. "q4-report". Defaults to the document title or "document".',
        ),
      title: z
        .string()
        .optional()
        .describe(
          'Document title, used when the HTML has no <title> and as the default file name.',
        ),
      paperSize: z.enum(['a4', 'letter', 'legal']).default('a4'),
      landscape: z.boolean().optional().describe('Use landscape orientation.'),
      printBackground: z
        .boolean()
        .default(true)
        .describe('Print background colors and images.'),
    })
    .strict(),
  annotations: { title: 'Create a PDF document', readOnlyHint: true },
  handler: async (args, ctx) => {
    const title = args.title?.trim() || args.filename?.trim() || 'document'
    const html = ensureHtmlDocument(args.html, title)
    const bytes = await renderHtmlToPdf(ctx, html, {
      paperSize: args.paperSize,
      landscape: args.landscape,
      printBackground: args.printBackground,
    })
    const path = await writeNamedToolOutputFile({
      filename: args.filename ?? title,
      extension: 'pdf',
      content: bytes,
    })
    return textResult(`Saved the PDF (${bytes.length} bytes) to: ${path}`, {
      filename: path.split(/[\\/]/).pop() ?? path,
      path,
      bytes: bytes.length,
    })
  },
})
