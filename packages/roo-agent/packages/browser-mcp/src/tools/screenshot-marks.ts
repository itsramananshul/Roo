import type { ScreenshotAnnotation } from '@roo/browser-core/core/screenshot'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { z } from 'zod/v4'
import { defineTool } from './framework'
import {
  type PageMark,
  pageMarksKey,
  pageScroll,
  rememberMarks,
} from './marks-store'
import { writeTempToolOutputBinaryFile } from './output-file'
import { wrapUntrusted } from './trust-boundary'

/**
 * Set-of-marks screenshot: the visible viewport with a numbered box over each
 * interactive element, plus a table mapping each number to its snapshot ref
 * and center point. Lets a vision model pick a target from the picture and
 * act on it with `act` mark=N. The overlay itself is painted by browser-core
 * (the same one `screenshot annotate=true` uses), so numbers equal ref numbers.
 */

const DEFAULT_FORMAT = 'jpeg'
const DEFAULT_QUALITY = 80

/** Converts capture annotations (CSS viewport px) into marks with click centers. */
export function marksFromAnnotations(
  annotations: ScreenshotAnnotation[],
): PageMark[] {
  return annotations
    .map((annotation) => {
      const center = annotation.point ?? {
        x: annotation.box.x + annotation.box.width / 2,
        y: annotation.box.y + annotation.box.height / 2,
      }
      return {
        mark: annotation.number,
        ref: annotation.ref,
        role: annotation.role,
        ...(annotation.name && { name: annotation.name }),
        x: annotation.box.x,
        y: annotation.box.y,
        width: annotation.box.width,
        height: annotation.box.height,
        centerX: Math.round(center.x),
        centerY: Math.round(center.y),
      }
    })
    .sort((left, right) => left.mark - right.mark)
}

function cleanCell(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/\|/g, '/').slice(0, 80)
}

function formatMarkTable(marks: PageMark[]): string {
  return [
    '| mark | role | name | ref | center x,y |',
    ...marks.map(
      (mark) =>
        `| ${mark.mark} | ${mark.role} | ${cleanCell(mark.name ?? '')} | ${mark.ref} | ${mark.centerX},${mark.centerY} |`,
    ),
  ].join('\n')
}

/**
 * The saved file is in screen pixels, the marks in page pixels. On a scaled
 * display or a zoomed page they differ, so say what image_annotate needs to
 * draw on the file.
 */
async function fileScaleNote(
  browser: BrowserSession,
  page: number,
): Promise<string> {
  try {
    const { session } = await browser.pages.getSession(page)
    const { result } = await session.Runtime.evaluate({
      expression: 'devicePixelRatio',
      returnByValue: true,
    })
    const factor = Number(Number(result?.value).toPrecision(5))
    if (!(factor > 0) || factor === 1) return ''
    return `\nThe image has ${factor} pixels per page pixel; the table is in page pixels, as act takes them. To draw on the saved image with these coordinates, pass image_annotate scale=${factor}.`
  } catch {
    return ''
  }
}

export const screenshot_marks = defineTool({
  name: 'screenshot_marks',
  description:
    'Screenshot the visible viewport with a numbered box over every visible interactive element (set-of-marks), returned inline and saved to a file. Also returns a table: mark -> role, name, element ref and center x/y in CSS pixels. Use it when you need to see the page to decide what to click: then call act with mark=N (resolved to the element ref, or to its center for the *_at kinds). Marks belong to the latest screenshot_marks of that page; take a new one after the page changes.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      format: z.enum(['jpeg', 'png', 'webp']).default(DEFAULT_FORMAT),
      quality: z
        .number()
        .int()
        .min(0)
        .max(100)
        .optional()
        .describe('JPEG quality (default 80).'),
    })
    .strict(),
  annotations: { title: 'Screenshot with numbered marks', readOnlyHint: true },
  handler: async (args, ctx) => {
    const capture = await ctx.session.screenshot(args.page, {
      format: args.format,
      annotate: true,
      ...(args.format === 'jpeg' && {
        quality: args.quality ?? DEFAULT_QUALITY,
      }),
    })
    const marks = marksFromAnnotations(capture.annotations)
    // Of the snapshot the marks came from: the tab's own address is only
    // brought up to date now and then.
    const document = ctx.session.observe(args.page).lastDocument
    const url = document?.url ?? ctx.session.pages.getInfo(args.page)?.url
    const scroll = await pageScroll(ctx.session, args.page)
    rememberMarks(pageMarksKey(ctx.session, args.page), {
      pageId: args.page,
      url,
      documentId: document?.documentId,
      ...(scroll && { scrollX: scroll.x, scrollY: scroll.y }),
      capturedAt: Date.now(),
      marks,
    })

    const bytes = Buffer.from(capture.data, 'base64')
    const path = await writeTempToolOutputBinaryFile({
      toolName: 'screenshot-marks',
      extension: args.format === 'jpeg' ? 'jpg' : args.format,
      content: bytes,
    })
    const scaleNote = await fileScaleNote(ctx.session, args.page)
    const skipped = capture.skipped ?? []
    const skippedNote = skipped.length
      ? `\nNot numbered (${skipped.length} visible element(s) that numbered screenshots cannot place): ${wrapUntrusted(
          skipped
            .map(
              (item) =>
                `${item.ref} (${cleanCell(item.role)}${item.name ? ` "${cleanCell(item.name)}"` : ''}, ${item.reason})`,
            )
            .join('; '),
          url ?? 'unknown',
        )}`
      : ''
    const summary =
      marks.length === 0
        ? 'No visible interactive elements were found in the viewport. Scroll, or use snapshot.'
        : `${marks.length} mark(s). Use act with mark=N on page ${args.page}.\n${wrapUntrusted(
            formatMarkTable(marks),
            url ?? 'unknown',
          )}`
    return {
      content: [
        { type: 'image', data: capture.data, mimeType: capture.mimeType },
        {
          type: 'text',
          text: `${summary}${skippedNote}\nImage saved to: ${path}${scaleNote}`,
        },
      ],
      structuredContent: {
        page: args.page,
        path,
        marks,
        ...(skipped.length > 0 && { skipped }),
      },
    }
  },
})
