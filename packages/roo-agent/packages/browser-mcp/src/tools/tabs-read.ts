import { z } from 'zod/v4'
import { MAX_TIMER_DELAY_MS, startCallBudget } from './call-budget'
import {
  defineTool,
  racePageHold,
  textResult,
  throwIfAborted,
} from './framework'
import { writeTempToolOutputFile } from './output-file'
import { wrapUntrusted } from './trust-boundary'
import { runWebRead, type WebReadOutcome } from './web-read/read-page'

/**
 * `tabs_read`: several open tabs as readable text in one call, for comparing
 * or summarizing across pages.
 *
 * Each tab goes through the same extraction as `web_read` with `page`, so a
 * structured page (a GitHub file, a Reddit thread, a feed) reads the same way
 * here. Tabs are read as they stand: no consent banner is dismissed and
 * nothing on them is clicked. One tab failing (closed, frozen, a PDF) becomes
 * a line in its section, never a failed call.
 */

export const TABS_READ_LIMITS = {
  MAX_TABS: 10,
  DEFAULT_CHARS_PER_TAB: 4_000,
  MAX_CHARS_PER_TAB: 20_000,
  /** Tabs read at the same time; CDP evaluation is cheap but not free. */
  CONCURRENCY: 3,
} as const

export interface TabReading {
  page: number
  title: string | null
  url: string | null
  status: WebReadOutcome['status'] | 'error'
  text: string
  contentLength: number
  truncated: boolean
  /** Full text, when it did not fit the per-tab budget. */
  path?: string
  note?: string
}

const BUDGET_NOTE =
  "Not read: this call's time budget ran out before this tab was read. Call tabs_read again for this tab."

function resultText(result: {
  content: Array<{ type: string; text?: string }>
}): string {
  return result.content
    .map((item) => (item.type === 'text' ? (item.text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
}

function unreadReading(
  ctx: Parameters<typeof runWebRead>[0],
  page: number,
  note: string,
): TabReading {
  const info = ctx.session.pages.getInfo(page)
  return {
    page,
    title: info?.title ?? null,
    url: info?.url ?? null,
    status: 'error',
    text: '',
    contentLength: 0,
    truncated: false,
    note,
  }
}

async function readOne(
  ctx: Parameters<typeof runWebRead>[0],
  page: number,
  maxChars: number,
): Promise<TabReading> {
  try {
    const guarded = await racePageHold('tabs_read', page, ctx, (signal) =>
      runWebRead(
        { ...ctx, signal },
        {
          page,
          mode: 'auto',
          // Read the tab as the user sees it: keepOpen forces the in-browser
          // path (their session) over public site APIs, and the tab is theirs
          // anyway.
          keepOpen: true,
          dismissConsent: false,
        },
      ),
    )
    if ('held' in guarded) {
      return unreadReading(ctx, page, resultText(guarded.held))
    }
    const outcome = guarded.value
    const extracted = outcome.extracted
    const title =
      extracted?.title ?? ctx.session.pages.getInfo(page)?.title ?? null
    if (!extracted) {
      const note =
        outcome.status === 'unsupported' && /pdf/i.test(outcome.note ?? '')
          ? `This tab shows a PDF; read it with pdf_read page=${page}.`
          : (outcome.note ??
            (outcome.status === 'captcha'
              ? 'A CAPTCHA blocks this tab; the user has to solve it.'
              : outcome.status === 'login_required'
                ? 'This tab asks to sign in; the user has to do that.'
                : 'No readable content.'))
      return {
        page,
        title,
        url: outcome.sourceUrl || null,
        status: outcome.status,
        text: '',
        contentLength: 0,
        truncated: false,
        note,
      }
    }
    const body = extracted.markdown.trim()
    if (body.length <= maxChars) {
      return {
        page,
        title,
        url: outcome.sourceUrl,
        status: outcome.status,
        text: body,
        contentLength: body.length,
        truncated: false,
      }
    }
    const path = await writeTempToolOutputFile({
      toolName: 'tabs_read',
      extension: 'md',
      content: wrapUntrusted(body, outcome.sourceUrl),
    })
    return {
      page,
      title,
      url: outcome.sourceUrl,
      status: outcome.status,
      text: body.slice(0, maxChars),
      contentLength: body.length,
      truncated: true,
      path,
    }
  } catch (error) {
    throwIfAborted(ctx.signal)
    const info = ctx.session.pages.getInfo(page)
    return {
      page,
      title: info?.title ?? null,
      url: info?.url ?? null,
      status: 'error',
      text: '',
      contentLength: 0,
      truncated: false,
      note: error instanceof Error ? error.message : String(error),
    }
  }
}

export function formatTabReading(reading: TabReading): string {
  const lines = [
    `## Page ${reading.page}: ${reading.title ?? '(untitled)'}`,
    `URL: ${reading.url ?? 'unknown'}`,
  ]
  if (reading.status !== 'ok') lines.push(`Status: ${reading.status}`)
  if (reading.note) lines.push(`Note: ${reading.note}`)
  if (reading.text) {
    if (reading.truncated) {
      lines.push(
        `Length: ${reading.contentLength} chars; showing ${reading.text.length}. Full text: ${reading.path}`,
      )
    }
    lines.push('', wrapUntrusted(reading.text, reading.url ?? 'unknown'))
  }
  return lines.join('\n')
}

export const tabs_read = defineTool({
  name: 'tabs_read',
  description: `Read several open tabs in one call (up to ${TABS_READ_LIMITS.MAX_TABS}): each tab's title, URL and readable text, extracted like web_read. Use it to compare, cross-reference or summarize across tabs instead of reading them one by one. Page ids come from tabs list. Tabs are read as they are (nothing is clicked); a tab that cannot be read is reported in its own section without failing the others. A tab showing a PDF points to pdf_read.`,
  input: z
    .object({
      pages: z
        .array(z.number().int())
        .min(1)
        .max(TABS_READ_LIMITS.MAX_TABS)
        .describe('Page ids from `tabs` list.'),
      maxCharsPerTab: z
        .number()
        .int()
        .min(500)
        .max(TABS_READ_LIMITS.MAX_CHARS_PER_TAB)
        .default(TABS_READ_LIMITS.DEFAULT_CHARS_PER_TAB)
        .describe(
          'Inline character budget per tab; longer text spills to a file.',
        ),
    })
    .strict(),
  annotations: {
    title: 'Read several tabs',
    readOnlyHint: true,
    openWorldHint: true,
  },
  handler: async (args, ctx) => {
    const pages = [...new Set(args.pages)]
    const readings: TabReading[] = new Array(pages.length)
    const budget = startCallBudget(ctx)
    let next = 0
    const readWithinBudget = async (page: number): Promise<TabReading> => {
      if (budget.expired()) return unreadReading(ctx, page, BUDGET_NOTE)
      const remaining = budget.remainingMs()
      if (remaining === undefined)
        return readOne(ctx, page, args.maxCharsPerTab)
      const controller = new AbortController()
      const followParent = () => controller.abort(ctx.signal?.reason)
      if (ctx.signal?.aborted) followParent()
      else ctx.signal?.addEventListener('abort', followParent, { once: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      const outOfTime = new Promise<'outOfTime'>((resolve) => {
        timer = setTimeout(
          () => resolve('outOfTime'),
          Math.min(remaining, MAX_TIMER_DELAY_MS),
        )
      })
      try {
        const outcome = await Promise.race([
          readOne(
            { ...ctx, signal: controller.signal },
            page,
            args.maxCharsPerTab,
          ),
          outOfTime,
        ])
        if (outcome === 'outOfTime') {
          controller.abort(new Error('The call budget ran out.'))
          return unreadReading(ctx, page, BUDGET_NOTE)
        }
        return outcome
      } finally {
        if (timer) clearTimeout(timer)
        ctx.signal?.removeEventListener('abort', followParent)
      }
    }
    const worker = async () => {
      while (next < pages.length) {
        const index = next++
        throwIfAborted(ctx.signal)
        readings[index] = await readWithinBudget(pages[index] as number)
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(TABS_READ_LIMITS.CONCURRENCY, pages.length) },
        worker,
      ),
    )

    const read = readings.filter((reading) => reading.text).length
    const header = `Read ${read} of ${readings.length} tab${readings.length === 1 ? '' : 's'}.`
    return textResult(
      [header, ...readings.map(formatTabReading)].join('\n\n'),
      {
        count: readings.length,
        read,
        tabs: readings.map(({ text, ...meta }) => ({
          ...meta,
          length: text.length,
        })),
      },
    )
  },
})
