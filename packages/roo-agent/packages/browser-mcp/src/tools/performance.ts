import type { AXNode } from '@roo/browser-core/core/snapshot/ax-types'
import type { DataCollectedEvent } from '@roo/cdp-protocol/domains/tracing'
import { z } from 'zod/v4'
import { defineTool, errorResult, textResult } from './framework'
import { writeTempToolOutputFile } from './output-file'
import {
  type AuditCategory,
  auditFindings,
  collectAuditFacts,
  formatAudit,
} from './page-audit'
import {
  dropPageMonitor,
  existingPageMonitor,
  getPageMonitor,
  livePageMonitors,
  monitorState,
  type PageMonitor,
  peekMonitorState,
} from './page-monitor'
import { keepTabLive, releaseTabLive } from './tab-guard'
import { analyzeTrace, formatInsights, type TraceEvent } from './trace-insights'
import { wrapUntrusted } from './trust-boundary'

/**
 * `performance`: record a Chrome performance trace of one page and summarize
 * it (trace-insights.ts), or run the accessibility/SEO audit (page-audit.ts).
 *
 * Tracing runs on the page's passive monitor session with transferMode
 * ReportEvents, so events arrive as Tracing.dataCollected and are kept in
 * memory up to TRACE_LIMITS.MAX_EVENTS; the full trace is saved as a file the
 * user can open in DevTools' Performance panel.
 */

export const TRACE_LIMITS = {
  /** Events kept from one trace; later ones are dropped and noted. */
  MAX_EVENTS: 400_000,
  /** How long `trace` waits for the reloaded page's load event. */
  LOAD_WAIT_MS: 45_000,
  /** Quiet time after load so late LCP candidates and shifts are recorded. */
  SETTLE_MS: 2_500,
  /** How long `stop` waits for Chromium to flush the buffered events. */
  FLUSH_WAIT_MS: 30_000,
} as const

const TRACE_CATEGORIES = [
  '-*',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'toplevel',
  'loading',
  'blink.user_timing',
  'v8.execute',
  'latencyInfo',
]

interface TraceState {
  recording: boolean
  /** Ended, but its events are still coming in. */
  flushing: boolean
  events: TraceEvent[]
  dropped: number
  listening: boolean
  page?: number
  complete?: () => void
}

function traceState(monitor: PageMonitor): TraceState {
  return monitorState(monitor, 'trace', () => {
    const state: TraceState = {
      recording: false,
      flushing: false,
      events: [],
      dropped: 0,
      listening: false,
    }
    monitor.keepWhile(() => state.recording || state.flushing)
    return state
  })
}

async function startTrace(monitor: PageMonitor, page: number): Promise<void> {
  const state = traceState(monitor)
  if (state.recording) {
    const where = state.page === undefined ? 'this page' : `page ${state.page}`
    throw new Error(`a trace is already recording on ${where}; stop it first`)
  }
  if (!state.listening) {
    monitor.on('Tracing.dataCollected', (params) => {
      for (const event of (params as DataCollectedEvent).value) {
        if (state.events.length >= TRACE_LIMITS.MAX_EVENTS) state.dropped++
        else state.events.push(event as unknown as TraceEvent)
      }
    })
    monitor.on('Tracing.tracingComplete', () => state.complete?.())
    state.listening = true
  }
  state.events = []
  state.dropped = 0
  await monitor.session.Tracing.start({
    transferMode: 'ReportEvents',
    traceConfig: {
      recordMode: 'recordAsMuchAsPossible',
      includedCategories: TRACE_CATEGORIES,
    },
  })
  state.recording = true
  state.page = page
}

async function stopTrace(
  monitor: PageMonitor,
  flushWaitMs: number = TRACE_LIMITS.FLUSH_WAIT_MS,
): Promise<{ events: TraceEvent[]; dropped: number }> {
  const state = traceState(monitor)
  if (!state.recording) {
    throw new Error('no trace is recording on this page; use action "start"')
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const done = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, flushWaitMs)
    state.complete = () => {
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
  })
  state.recording = false
  state.flushing = true
  try {
    await monitor.session.Tracing.end()
    await done
  } catch (error) {
    if (timer !== undefined) clearTimeout(timer)
    state.complete = undefined
    state.recording = true
    throw error
  } finally {
    state.flushing = false
  }
  state.complete = undefined
  const result = { events: state.events, dropped: state.dropped }
  state.events = []
  state.page = undefined
  return result
}

/** How long a tab handoff waits for a trace's buffered events. */
export const TRACE_HANDOFF_FLUSH_WAIT_MS = 1_000

/**
 * Ends a recording trace on a page that goes back to the user. Nobody may stop
 * it there afterwards, and the browser records only one at a time, so one that
 * will not end loses its session.
 */
export async function stopRecordingTrace(
  browser: Parameters<typeof existingPageMonitor>[0],
  pageId: number,
  flushWaitMs: number = TRACE_LIMITS.FLUSH_WAIT_MS,
): Promise<'none' | 'stopped' | 'failed'> {
  const monitor = await existingPageMonitor(browser, pageId)
  if (!monitor) return 'none'
  const state = peekMonitorState<TraceState>(monitor, 'trace')
  if (!state?.recording) return 'none'
  try {
    await stopTrace(monitor, flushWaitMs).catch(() =>
      dropPageMonitor(browser, monitor),
    )
    return 'stopped'
  } catch {
    return 'failed'
  }
}

/** The page whose recording keeps the browser from starting another trace. */
function recordingPage(
  browser: Parameters<typeof livePageMonitors>[0],
): number | undefined {
  for (const monitor of livePageMonitors(browser)) {
    const state = peekMonitorState<TraceState>(monitor, 'trace')
    if (state?.recording && state.page !== undefined) return state.page
  }
  return undefined
}

async function reloadAndWait(monitor: PageMonitor): Promise<boolean> {
  await monitor.enableOnce('Page', () => monitor.session.Page.enable())
  const loaded = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      off()
      resolve(false)
    }, TRACE_LIMITS.LOAD_WAIT_MS)
    const off = monitor.on('Page.loadEventFired', () => {
      clearTimeout(timer)
      off()
      resolve(true)
    })
  })
  await monitor.session.Page.reload({})
  const ok = await loaded
  await new Promise((resolve) => setTimeout(resolve, TRACE_LIMITS.SETTLE_MS))
  return ok
}

async function summarize(
  page: number,
  url: string | undefined,
  trace: { events: TraceEvent[]; dropped: number },
  note?: string,
) {
  const insights = analyzeTrace(trace.events)
  const path = await writeTempToolOutputFile({
    toolName: 'performance-trace',
    extension: 'json',
    content: JSON.stringify({ traceEvents: trace.events }),
  })
  const lines = [
    formatInsights(insights),
    ...(note ? [note] : []),
    ...(trace.dropped
      ? [
          `Trace was cut at ${TRACE_LIMITS.MAX_EVENTS} events (${trace.dropped} dropped); later activity is missing.`,
        ]
      : []),
    `Full trace (${trace.events.length} events, opens in DevTools > Performance): ${path}`,
  ]
  return textResult(wrapUntrusted(lines.join('\n'), url ?? 'trace'), {
    page,
    ...insights,
    eventCount: trace.events.length,
    dropped: trace.dropped,
    path,
  })
}

export const performance = defineTool({
  name: 'performance',
  description:
    'Measure and audit one page. `trace` reloads the page while recording a Chrome performance trace and reports FCP, LCP, CLS, long tasks with total blocking time, and render-blocking requests; `start`/`stop` record around actions you take instead (no reload). The full trace is saved for DevTools. `audit` runs Lighthouse-style accessibility and SEO checks (alt text, accessible names, labels, contrast, headings, lang, zoom, title/description, robots, canonical, h1, link text, structured data) on the current page without changing it.',
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z.enum(['trace', 'start', 'stop', 'audit']).default('trace'),
      categories: z
        .array(z.enum(['accessibility', 'seo']))
        .min(1)
        .optional()
        .describe('audit: which checks to run (default both).'),
    })
    .strict(),
  annotations: { title: 'Performance trace and page audit' },
  handler: async (args, ctx) => {
    const monitor = await getPageMonitor(ctx.session, args.page)
    const url = (await ctx.session.pages.refresh(args.page))?.url
    // A background tab does not paint, so its paint metrics would be missing
    // or wrong: keep it rendering while recording. An agent's own tabs are
    // already kept live (tab-guard); otherwise undo it when recording ends.
    const borrowLive = !ctx.caller && args.action !== 'audit'
    if (borrowLive && args.action !== 'stop') {
      await keepTabLive(ctx.session, args.page)
    }
    try {
      switch (args.action) {
        case 'audit': {
          const categories: AuditCategory[] = args.categories ?? [
            'accessibility',
            'seo',
          ]
          const { session } = await ctx.session.pages.getSession(args.page)
          const facts = await collectAuditFacts(session)
          const axNodes = categories.includes('accessibility')
            ? ((await session.Accessibility.getFullAXTree({}))
                .nodes as AXNode[])
            : []
          const findings = auditFindings(facts, axNodes, categories)
          return textResult(
            wrapUntrusted(formatAudit(facts, findings, categories), facts.url),
            { page: args.page, url: facts.url, findings },
          )
        }
        case 'start':
          await startTrace(monitor, args.page)
          return textResult(
            `Recording a performance trace of page ${args.page}. Act on the page, then call performance with action "stop".`,
            { page: args.page, recording: true },
          )
        case 'stop':
          return await summarize(args.page, url, await stopTrace(monitor))
        case 'trace': {
          await startTrace(monitor, args.page)
          let loaded = false
          try {
            loaded = await reloadAndWait(monitor)
          } catch (error) {
            await stopTrace(monitor).catch(() => {})
            throw error
          }
          return await summarize(
            args.page,
            url,
            await stopTrace(monitor),
            loaded
              ? undefined
              : `The page had not fired its load event after ${TRACE_LIMITS.LOAD_WAIT_MS / 1000} s; the trace covers what happened until then.`,
          )
        }
      }
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error)
      if (/Tracing has already been started/i.test(message)) {
        const holder = recordingPage(ctx.session)
        if (holder !== undefined) {
          message = `${message} (a trace is recording on page ${holder}; stop it there first)`
        }
      }
      return errorResult(`performance ${args.action}: ${message}`)
    } finally {
      // Also after a failed stop or a second start: the trace still records,
      // or its last events are still coming in.
      const { recording, flushing } = traceState(monitor)
      if (borrowLive && !recording && !flushing) {
        await releaseTabLive(ctx.session, args.page)
      }
    }
  },
})
