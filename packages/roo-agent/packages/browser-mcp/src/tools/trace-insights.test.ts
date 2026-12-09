import { describe, expect, it } from 'bun:test'
import {
  analyzeTrace,
  cumulativeLayoutShift,
  formatInsights,
  type TraceEvent,
} from './trace-insights'

const NAV = 1_000_000_000 // µs
const at = (ms: number) => NAV + ms * 1000
const main = { pid: 1, tid: 7 }

function trace(): TraceEvent[] {
  return [
    {
      name: 'thread_name',
      ph: 'M',
      ts: 0,
      ...main,
      args: { name: 'CrRendererMain' },
    },
    {
      name: 'thread_name',
      ph: 'M',
      ts: 0,
      pid: 1,
      tid: 9,
      args: { name: 'Compositor' },
    },
    {
      name: 'navigationStart',
      ph: 'R',
      ts: NAV,
      ...main,
      args: {
        data: {
          isLoadingMainFrame: true,
          navigationId: 'n1',
          documentLoaderURL: 'https://example.test/',
        },
      },
    },
    {
      name: 'ResourceSendRequest',
      ph: 'I',
      ts: at(5),
      ...main,
      args: {
        data: {
          requestId: 'r1',
          url: 'https://example.test/app.css',
          renderBlocking: 'blocking',
        },
      },
    },
    {
      name: 'ResourceFinish',
      ph: 'I',
      ts: at(400),
      ...main,
      args: { data: { requestId: 'r1', finishTime: at(320) / 1_000_000 } },
    },
    {
      name: 'ResourceSendRequest',
      ph: 'I',
      ts: at(6),
      ...main,
      args: {
        data: {
          requestId: 'r2',
          url: 'https://example.test/lazy.js',
          renderBlocking: 'non_blocking',
        },
      },
    },
    {
      name: 'firstContentfulPaint',
      ph: 'R',
      ts: at(500),
      ...main,
      args: { data: { navigationId: 'n1' } },
    },
    {
      name: 'largestContentfulPaint::Candidate',
      ph: 'R',
      ts: at(600),
      ...main,
      args: { data: { navigationId: 'n1', type: 'text', size: 100 } },
    },
    {
      name: 'largestContentfulPaint::Candidate',
      ph: 'R',
      ts: at(1800),
      ...main,
      args: {
        data: { navigationId: 'n1', type: 'image', size: 50000 },
      },
    },
    {
      name: 'MarkDOMContent',
      ph: 'R',
      ts: at(700),
      ...main,
      args: { data: { isMainFrame: true } },
    },
    {
      name: 'MarkLoad',
      ph: 'R',
      ts: at(2000),
      ...main,
      args: { data: { isMainFrame: true } },
    },
    // Long task with a script culprit (180 ms -> 130 ms blocking).
    {
      name: 'ThreadControllerImpl::RunTask',
      ph: 'X',
      ts: at(900),
      dur: 180_000,
      ...main,
    },
    // The nested RunTask of the same task is not counted twice.
    { name: 'RunTask', ph: 'X', ts: at(900), dur: 179_000, ...main },
    {
      name: 'FunctionCall',
      ph: 'X',
      ts: at(905),
      dur: 170_000,
      ...main,
      args: { data: { url: 'https://example.test/app.js' } },
    },
    // Long task with 70 ms -> 20 ms blocking.
    { name: 'RunTask', ph: 'X', ts: at(1200), dur: 70_000, ...main },
    // Short task and a long task on another thread: ignored.
    { name: 'RunTask', ph: 'X', ts: at(1300), dur: 40_000, ...main },
    { name: 'RunTask', ph: 'X', ts: at(1300), dur: 400_000, pid: 1, tid: 9 },
    // Shifts: two in one window, one after input (ignored).
    {
      name: 'LayoutShift',
      ph: 'I',
      ts: at(1000),
      ...main,
      args: { data: { weighted_score_delta: 0.05, had_recent_input: false } },
    },
    {
      name: 'LayoutShift',
      ph: 'I',
      ts: at(1500),
      ...main,
      args: { data: { weighted_score_delta: 0.08, had_recent_input: false } },
    },
    {
      name: 'LayoutShift',
      ph: 'I',
      ts: at(1600),
      ...main,
      args: { data: { weighted_score_delta: 0.5, had_recent_input: true } },
    },
  ]
}

describe('analyzeTrace', () => {
  const insights = analyzeTrace(trace())

  it('reports paint and load milestones from navigation start', () => {
    expect(insights.navigationUrl).toBe('https://example.test/')
    expect(insights.fcpMs).toBe(500)
    expect(insights.lcpMs).toBe(1800)
    expect(insights.lcpElement).toContain('image')
    expect(insights.domContentLoadedMs).toBe(700)
    expect(insights.loadMs).toBe(2000)
  })

  it('finds long tasks on the renderer main thread and totals blocking time', () => {
    expect(insights.longTaskCount).toBe(2)
    expect(insights.totalBlockingTimeMs).toBe(150)
    expect(insights.longTasks[0]).toMatchObject({
      startMs: 900,
      durationMs: 180,
      culprit: 'FunctionCall https://example.test/app.js',
    })
  })

  it('computes CLS without shifts after input', () => {
    expect(insights.cls).toBe(0.13)
    expect(insights.topShifts[0]?.score).toBe(0.08)
  })

  it('lists only render-blocking requests with their timing', () => {
    expect(insights.renderBlocking).toEqual([
      {
        url: 'https://example.test/app.css',
        blocking: 'blocking',
        startMs: 5,
        endMs: 320,
        durationMs: 315,
      },
    ])
  })

  it('formats a readable summary with ratings', () => {
    const text = formatInsights(insights)
    expect(text).toContain('LCP 1800 ms (good')
    expect(text).toContain('total blocking time 150 ms (good)')
    expect(text).toContain('CLS: 0.13 (needs improvement)')
    expect(text).toContain('app.css (315 ms')
  })

  it('says when a trace has no navigation', () => {
    const idle = analyzeTrace([
      { name: 'RunTask', ph: 'X', ts: 10, dur: 10, pid: 1, tid: 1 },
    ])
    expect(idle.lcpMs).toBeUndefined()
    expect(formatInsights(idle)).toContain('did not include a navigation')
  })
})

describe('cumulativeLayoutShift', () => {
  it('takes the worst session window (1 s gap, 5 s cap)', () => {
    expect(
      cumulativeLayoutShift([
        { atMs: 0, score: 0.1 },
        { atMs: 500, score: 0.1 },
        // gap > 1 s starts a new window
        { atMs: 2000, score: 0.05 },
      ]),
    ).toBeCloseTo(0.2)
    // A window is capped at 5 s even without gaps.
    const steady = Array.from({ length: 12 }, (_, i) => ({
      atMs: i * 900,
      score: 0.01,
    }))
    expect(cumulativeLayoutShift(steady)).toBeCloseTo(0.06)
  })
})
