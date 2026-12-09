/**
 * Turns a Chrome trace (the Trace Event Format that Tracing.dataCollected
 * delivers) into the handful of insights an agent can act on: long tasks and
 * total blocking time, paint milestones and LCP, CLS with its biggest shifts,
 * and render-blocking requests. Pure and synchronous, so it is tested against
 * small synthetic traces; the `performance` tool records the real ones.
 *
 * Timestamps in a trace are microseconds on one monotonic clock; everything
 * reported here is milliseconds from the main frame's navigation start (or the
 * first event when the trace does not include a navigation).
 */

export interface TraceEvent {
  name: string
  cat?: string
  ph: string
  ts: number
  dur?: number
  pid?: number
  tid?: number
  args?: Record<string, unknown>
}

export interface LongTask {
  startMs: number
  durationMs: number
  /** The script or activity that took most of the task, when known. */
  culprit?: string
}

export interface LayoutShiftInfo {
  atMs: number
  score: number
}

export interface RenderBlockingRequest {
  url: string
  startMs: number
  endMs?: number
  durationMs?: number
  blocking: string
}

export interface TraceInsights {
  durationMs: number
  navigationUrl?: string
  fcpMs?: number
  lcpMs?: number
  lcpElement?: string
  domContentLoadedMs?: number
  loadMs?: number
  longTasks: LongTask[]
  longTaskCount: number
  totalBlockingTimeMs: number
  cls: number
  topShifts: LayoutShiftInfo[]
  renderBlocking: RenderBlockingRequest[]
}

const LONG_TASK_MS = 50
const CLS_GAP_MS = 1_000
const CLS_WINDOW_MS = 5_000

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {}

function dataOf(event: TraceEvent): Record<string, unknown> {
  return record(event.args?.data)
}

/** Renderer main threads (pid:tid) named CrRendererMain in the metadata. */
function rendererMainThreads(events: readonly TraceEvent[]): Set<string> {
  const threads = new Set<string>()
  for (const event of events) {
    if (
      event.ph === 'M' &&
      event.name === 'thread_name' &&
      event.args?.name === 'CrRendererMain'
    ) {
      threads.add(`${event.pid}:${event.tid}`)
    }
  }
  return threads
}

/** Maximum session-window CLS (1 s gap, 5 s cap), ignoring shifts after input. */
export function cumulativeLayoutShift(
  shifts: readonly { atMs: number; score: number }[],
): number {
  let best = 0
  let current = 0
  let windowStart = Number.NEGATIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  for (const shift of [...shifts].sort((a, b) => a.atMs - b.atMs)) {
    if (
      shift.atMs - last > CLS_GAP_MS ||
      shift.atMs - windowStart > CLS_WINDOW_MS
    ) {
      current = 0
      windowStart = shift.atMs
    }
    current += shift.score
    last = shift.atMs
    best = Math.max(best, current)
  }
  return best
}

const CULPRIT_EVENTS = new Set([
  'FunctionCall',
  'EvaluateScript',
  'v8.compile',
  'ParseHTML',
  'Layout',
  'UpdateLayoutTree',
  'TimerFire',
  'EventDispatch',
])

type ToMs = (ts: number) => number

/** The longest script or layout inside a task, named by its URL or type. */
function culpritOf(
  task: TraceEvent,
  timed: readonly TraceEvent[],
): string | undefined {
  const end = task.ts + (task.dur ?? 0)
  let culprit: string | undefined
  let culpritDur = 0
  for (const inner of timed) {
    if (
      inner === task ||
      inner.ph !== 'X' ||
      inner.pid !== task.pid ||
      inner.tid !== task.tid ||
      inner.ts < task.ts ||
      inner.ts > end ||
      !CULPRIT_EVENTS.has(inner.name) ||
      (inner.dur ?? 0) <= culpritDur
    ) {
      continue
    }
    culpritDur = inner.dur ?? 0
    const data = dataOf(inner)
    const where =
      (typeof data.url === 'string' && data.url) ||
      (typeof data.functionName === 'string' && data.functionName) ||
      (typeof data.type === 'string' && data.type) ||
      ''
    culprit = where ? `${inner.name} ${where}` : inner.name
  }
  return culprit
}

/** Top-level tasks over 50 ms on a renderer main thread. */
function findLongTasks(
  events: readonly TraceEvent[],
  timed: readonly TraceEvent[],
  ms: ToMs,
): LongTask[] {
  const mainThreads = rendererMainThreads(events)
  const onMain = (e: TraceEvent) =>
    mainThreads.size === 0 || mainThreads.has(`${e.pid}:${e.tid}`)
  // Chromium nests RunTask inside ThreadControllerImpl::RunTask; count only
  // the outermost task of each nest.
  const tasks: TraceEvent[] = []
  const taskEnds = new Map<string, number>()
  for (const e of [...timed].sort((a, b) => a.ts - b.ts)) {
    if (
      e.ph !== 'X' ||
      (e.name !== 'RunTask' && e.name !== 'ThreadControllerImpl::RunTask') ||
      (e.dur ?? 0) / 1000 <= LONG_TASK_MS ||
      !onMain(e)
    ) {
      continue
    }
    const thread = `${e.pid}:${e.tid}`
    if (e.ts < (taskEnds.get(thread) ?? Number.NEGATIVE_INFINITY)) continue
    taskEnds.set(thread, e.ts + (e.dur ?? 0))
    tasks.push(e)
  }
  return tasks.map((task) => {
    const culprit = culpritOf(task, timed)
    return {
      startMs: ms(task.ts),
      durationMs: Math.round((task.dur ?? 0) / 100) / 10,
      ...(culprit && { culprit }),
    }
  })
}

/** Requests Chromium classified as render-blocking, slowest first. */
function findRenderBlocking(
  timed: readonly TraceEvent[],
  origin: number,
  ms: ToMs,
): RenderBlockingRequest[] {
  const finishes = new Map<string, TraceEvent>()
  for (const e of timed) {
    if (e.name === 'ResourceFinish') {
      const id = dataOf(e).requestId
      if (typeof id === 'string') finishes.set(id, e)
    }
  }
  const renderBlocking: RenderBlockingRequest[] = []
  for (const e of timed) {
    if (e.name !== 'ResourceSendRequest' || e.ts < origin) continue
    const data = dataOf(e)
    const blocking = String(data.renderBlocking ?? '')
    if (blocking !== 'blocking' && blocking !== 'in_body_parser_blocking') {
      continue
    }
    const finish =
      typeof data.requestId === 'string'
        ? finishes.get(data.requestId)
        : undefined
    const finishTime = Number(dataOf(finish ?? e).finishTime)
    const endTs =
      finish && Number.isFinite(finishTime) && finishTime > 0
        ? finishTime * 1_000_000
        : finish?.ts
    renderBlocking.push({
      url: String(data.url ?? ''),
      blocking,
      startMs: ms(e.ts),
      ...(endTs !== undefined && {
        endMs: ms(endTs),
        durationMs: Math.round((endTs - e.ts) / 100) / 10,
      }),
    })
  }
  return renderBlocking.sort(
    (a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0),
  )
}

export function analyzeTrace(events: readonly TraceEvent[]): TraceInsights {
  const timed = events.filter((e) => e.ph !== 'M' && Number.isFinite(e.ts))
  // A loop, not Math.min(...spread): traces hold hundreds of thousands of
  // events, more arguments than one call can take.
  let firstTs = Number.POSITIVE_INFINITY
  let lastTs = Number.NEGATIVE_INFINITY
  for (const e of timed) {
    firstTs = Math.min(firstTs, e.ts)
    lastTs = Math.max(lastTs, e.ts + (e.dur ?? 0))
  }

  // The main frame's navigation: the last navigationStart of the main frame
  // document (a reload during the trace starts a new one).
  const navStarts = timed.filter(
    (e) =>
      e.name === 'navigationStart' &&
      (dataOf(e).isLoadingMainFrame === true ||
        dataOf(e).isOutermostMainFrame === true),
  )
  const nav = navStarts.at(-1)
  const origin = nav?.ts ?? firstTs
  const navigationId = nav ? dataOf(nav).navigationId : undefined
  const ms = (ts: number) => Math.round((ts - origin) / 100) / 10
  const afterNav = (e: TraceEvent) => e.ts >= origin
  const sameNav = (e: TraceEvent) =>
    navigationId === undefined ||
    dataOf(e).navigationId === undefined ||
    dataOf(e).navigationId === navigationId

  const mark = (name: string, mainFrameOnly = true) =>
    timed.find(
      (e) =>
        e.name === name &&
        afterNav(e) &&
        (!mainFrameOnly ||
          dataOf(e).isMainFrame !== false ||
          dataOf(e).isOutermostMainFrame === true),
    )

  const fcp = timed.find(
    (e) => e.name === 'firstContentfulPaint' && afterNav(e) && sameNav(e),
  )
  const lcpCandidates = timed.filter(
    (e) =>
      e.name === 'largestContentfulPaint::Candidate' &&
      afterNav(e) &&
      sameNav(e) &&
      dataOf(e).isMainFrame !== false,
  )
  const lcp = lcpCandidates.at(-1)
  const dcl = mark('MarkDOMContent')
  const load = mark('MarkLoad')

  const longTasks = findLongTasks(events, timed, ms)
  const totalBlockingTimeMs = Math.round(
    longTasks.reduce((sum, task) => sum + (task.durationMs - LONG_TASK_MS), 0),
  )

  // CLS from LayoutShift events not caused by recent input.
  const shifts = timed
    .filter((e) => e.name === 'LayoutShift')
    .map((e) => {
      const data = dataOf(e)
      return {
        atMs: ms(e.ts),
        score: Number(data.weighted_score_delta ?? data.score ?? 0),
        input: data.had_recent_input === true,
      }
    })
    .filter((shift) => !shift.input && shift.score > 0)
  const cls = Math.round(cumulativeLayoutShift(shifts) * 1000) / 1000

  const renderBlocking = findRenderBlocking(timed, origin, ms)

  const lcpData = lcp ? dataOf(lcp) : {}
  return {
    durationMs: Number.isFinite(lastTs - firstTs)
      ? Math.round((lastTs - firstTs) / 1000)
      : 0,
    ...(nav &&
      typeof dataOf(nav).documentLoaderURL === 'string' && {
        navigationUrl: dataOf(nav).documentLoaderURL as string,
      }),
    ...(fcp && { fcpMs: ms(fcp.ts) }),
    ...(lcp && { lcpMs: ms(lcp.ts) }),
    ...(lcp && {
      lcpElement: `${String(lcpData.type ?? 'element')}${lcpData.size ? ` (${lcpData.size} px²)` : ''}`,
    }),
    ...(dcl && { domContentLoadedMs: ms(dcl.ts) }),
    ...(load && { loadMs: ms(load.ts) }),
    longTasks: [...longTasks]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 10),
    longTaskCount: longTasks.length,
    totalBlockingTimeMs,
    cls,
    topShifts: shifts
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(({ atMs, score }) => ({
        atMs,
        score: Math.round(score * 1000) / 1000,
      })),
    renderBlocking: renderBlocking.slice(0, 15),
  }
}

/** Web Vitals thresholds (good / needs improvement / poor). */
function rate(value: number, good: number, poor: number): string {
  return value <= good ? 'good' : value <= poor ? 'needs improvement' : 'poor'
}

export function formatInsights(insights: TraceInsights): string {
  const lines: string[] = []
  lines.push(
    `Trace: ${insights.durationMs} ms${insights.navigationUrl ? ` of ${insights.navigationUrl}` : ''}.`,
  )
  const milestones = [
    insights.fcpMs !== undefined &&
      `FCP ${insights.fcpMs} ms (${rate(insights.fcpMs, 1800, 3000)})`,
    insights.lcpMs !== undefined &&
      `LCP ${insights.lcpMs} ms (${rate(insights.lcpMs, 2500, 4000)}; ${insights.lcpElement})`,
    insights.domContentLoadedMs !== undefined &&
      `DOMContentLoaded ${insights.domContentLoadedMs} ms`,
    insights.loadMs !== undefined && `load ${insights.loadMs} ms`,
  ].filter(Boolean)
  lines.push(
    milestones.length
      ? milestones.join(', ')
      : 'No paint or load milestones in this trace (it did not include a navigation; use action "trace" to record a reload).',
  )
  lines.push(
    `Long tasks: ${insights.longTaskCount}, total blocking time ${insights.totalBlockingTimeMs} ms (${rate(insights.totalBlockingTimeMs, 200, 600)}).`,
  )
  for (const task of insights.longTasks.slice(0, 5)) {
    lines.push(
      `  - ${task.durationMs} ms at ${task.startMs} ms${task.culprit ? `: ${task.culprit}` : ''}`,
    )
  }
  lines.push(`CLS: ${insights.cls} (${rate(insights.cls, 0.1, 0.25)}).`)
  for (const shift of insights.topShifts.slice(0, 3)) {
    lines.push(`  - shift ${shift.score} at ${shift.atMs} ms`)
  }
  if (insights.renderBlocking.length) {
    lines.push(`Render-blocking requests: ${insights.renderBlocking.length}`)
    for (const request of insights.renderBlocking.slice(0, 8)) {
      lines.push(
        `  - ${request.url}${request.durationMs !== undefined ? ` (${request.durationMs} ms, done at ${request.endMs} ms)` : ''}${request.blocking === 'in_body_parser_blocking' ? ' [parser-blocking in body]' : ''}`,
      )
    }
  } else {
    lines.push('Render-blocking requests: none.')
  }
  return lines.join('\n')
}
