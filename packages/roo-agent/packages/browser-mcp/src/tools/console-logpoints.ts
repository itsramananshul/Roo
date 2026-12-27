import type { ScriptParsedEvent } from '@roo/cdp-protocol/domains/debugger'
import { monitorState, type PageMonitor } from './page-monitor'
import { pageRequest } from './page-request'

/**
 * Console logpoints: "log this expression whenever line N of file F runs",
 * without editing the page or pausing it.
 *
 * Each logpoint is a conditional breakpoint whose condition logs and returns
 * false, so V8 never actually pauses; the log line reaches the console buffer
 * the `console` tool already reads. Breakpoints live on the page's passive
 * monitor session (page-monitor.ts). When the file the agent names is an
 * original source behind a source map (bundled apps), the position is
 * translated to the generated script first.
 *
 * Enabling the debugger makes `debugger;` statements pause the page, so this
 * module resumes any pause it did not ask for at once.
 */

const MAX_LOGPOINTS = 50
const SOURCE_MAP_MAX_CHARS = 20_000_000

export interface Logpoint {
  id: string
  /** What the agent asked for. */
  file: string
  line: number
  column?: number
  expression: string
  /** Where the breakpoint was set (generated script when mapped). */
  resolved: { url: string; line: number; column?: number; mapped: boolean }[]
  breakpointIds: string[]
}

interface LogpointState {
  logpoints: Logpoint[]
  scripts: Map<string, { url: string; sourceMapURL?: string }>
  nextId: number
  enabled: boolean
  listening: boolean
}

function logpointState(monitor: PageMonitor): LogpointState {
  return monitorState(monitor, 'logpoints', () => ({
    logpoints: [],
    scripts: new Map(),
    nextId: 1,
    enabled: false,
    listening: false,
  }))
}

/** The breakpoint condition: log with a tag, never pause. */
export function logpointCondition(id: string, expression: string): string {
  return `(console.log(${JSON.stringify(`[logpoint ${id}]`)}, ${expression}), false)`
}

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Decodes one source-map VLQ field list ("AAAA,SAAS;..." segment). */
export function decodeVlq(segment: string): number[] {
  const values: number[] = []
  let shift = 0
  let value = 0
  for (const char of segment) {
    const digit = BASE64.indexOf(char)
    if (digit < 0) throw new Error(`bad VLQ digit ${char}`)
    value += (digit & 31) << shift
    if (digit & 32) {
      shift += 5
    } else {
      const negative = value & 1
      value >>>= 1
      values.push(negative ? -value : value)
      value = 0
      shift = 0
    }
  }
  return values
}

export interface SourceMap {
  sources: string[]
  sourceRoot?: string
  mappings: string
}

/**
 * Generated positions (0-based line/column) for an original source line
 * (0-based) in a source-map v3, earliest column per generated line.
 */
export function generatedPositions(
  map: SourceMap,
  sourceMatches: (source: string) => boolean,
  originalLine: number,
): { line: number; column: number }[] {
  const wanted = new Set<number>()
  map.sources.forEach((source, index) => {
    const full = map.sourceRoot ? `${map.sourceRoot}${source}` : source
    if (sourceMatches(full)) wanted.add(index)
  })
  if (wanted.size === 0) return []
  const best = new Map<number, number>()
  let source = 0
  let origLine = 0
  map.mappings.split(';').forEach((lineText, generatedLine) => {
    let column = 0
    for (const segment of lineText.split(',')) {
      if (!segment) continue
      const fields = decodeVlq(segment)
      column += fields[0] ?? 0
      if (fields.length < 4) continue
      source += fields[1] ?? 0
      origLine += fields[2] ?? 0
      if (wanted.has(source) && origLine === originalLine) {
        const previous = best.get(generatedLine)
        if (previous === undefined || column < previous) {
          best.set(generatedLine, column)
        }
      }
    }
  })
  return [...best].map(([line, column]) => ({ line, column }))
}

/** True when a script or source path names the file the agent gave. */
export function fileMatches(path: string, file: string): boolean {
  if (!file) return false
  const clean = (value: string) =>
    value.replace(/[?#].*$/, '').replace(/^webpack:\/\/[^/]*\//, '')
  return clean(path).endsWith(clean(file).replace(/^\.?\//, ''))
}

async function ensureDebugger(
  monitor: PageMonitor,
  state: LogpointState,
): Promise<void> {
  if (state.enabled) return
  if (!state.listening) {
    state.listening = true
    subscribeDebuggerEvents(monitor, state)
  }
  await monitor.session.Debugger.enable({})
  state.enabled = true
}

function subscribeDebuggerEvents(
  monitor: PageMonitor,
  state: LogpointState,
): void {
  monitor.on('Debugger.scriptParsed', (params) => {
    const event = params as ScriptParsedEvent
    if (!event.url) return
    state.scripts.set(event.scriptId, {
      url: event.url,
      ...(event.sourceMapURL && { sourceMapURL: event.sourceMapURL }),
    })
  })
  // Only conditional logpoints are ours and they never pause, so any pause
  // is a `debugger;` statement or similar: let the page carry on.
  monitor.on('Debugger.paused', () => {
    void monitor.session.Debugger.resume().catch(() => {})
  })
}

async function loadSourceMap(
  monitor: PageMonitor,
  scriptUrl: string,
  sourceMapURL: string,
): Promise<SourceMap | null> {
  try {
    let text: string
    if (sourceMapURL.startsWith('data:')) {
      const comma = sourceMapURL.indexOf(',')
      const meta = sourceMapURL.slice(0, comma)
      const data = sourceMapURL.slice(comma + 1)
      text = meta.includes(';base64')
        ? Buffer.from(data, 'base64').toString('utf8')
        : decodeURIComponent(data)
    } else {
      const url = new URL(sourceMapURL, scriptUrl).href
      // The monitor session evaluates in the page, so the map is fetched the
      // way DevTools would, with the page's own origin and cookies.
      const response = await pageRequest(monitor.session, url)
      if (!response.ok) return null
      text = response.text
    }
    if (text.length > SOURCE_MAP_MAX_CHARS) return null
    const parsed = JSON.parse(text) as Partial<SourceMap>
    if (!Array.isArray(parsed.sources) || typeof parsed.mappings !== 'string') {
      return null
    }
    return parsed as SourceMap
  } catch {
    return null
  }
}

export async function addLogpoint(
  monitor: PageMonitor,
  input: { file: string; line: number; column?: number; expression: string },
): Promise<Logpoint> {
  const state = logpointState(monitor)
  if (state.logpoints.length >= MAX_LOGPOINTS) {
    throw new Error(`at most ${MAX_LOGPOINTS} logpoints per page`)
  }
  await ensureDebugger(monitor, state)
  const id = `lp${state.nextId++}`
  const condition = logpointCondition(id, input.expression)
  const logpoint: Logpoint = {
    id,
    file: input.file,
    line: input.line,
    ...(input.column !== undefined && { column: input.column }),
    expression: input.expression,
    resolved: [],
    breakpointIds: [],
  }

  // Original sources behind a source map: set the breakpoint on each
  // generated script position the map gives for that line.
  const triedUrls = new Set<string>()
  try {
    for (const script of state.scripts.values()) {
      if (!script.sourceMapURL || fileMatches(script.url, input.file)) continue
      if (triedUrls.has(script.url)) continue
      triedUrls.add(script.url)
      const map = await loadSourceMap(monitor, script.url, script.sourceMapURL)
      if (!map) continue
      const positions = generatedPositions(
        map,
        (source) => fileMatches(source, input.file),
        input.line - 1,
      )
      const first = positions.sort((a, b) => a.line - b.line)[0]
      if (!first) continue
      const set = await monitor.session.Debugger.setBreakpointByUrl({
        url: script.url,
        lineNumber: first.line,
        columnNumber: first.column,
        condition,
      })
      logpoint.breakpointIds.push(set.breakpointId)
      logpoint.resolved.push({
        url: script.url,
        line: first.line + 1,
        column: first.column + 1,
        mapped: true,
      })
    }

    // Plain scripts (and scripts loaded later) by URL suffix.
    if (logpoint.breakpointIds.length === 0) {
      const escaped = input.file
        .replace(/^\.?\//, '')
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const set = await monitor.session.Debugger.setBreakpointByUrl({
        urlRegex: `${escaped}(\\?.*)?$`,
        lineNumber: input.line - 1,
        ...(input.column !== undefined && { columnNumber: input.column - 1 }),
        condition,
      })
      logpoint.breakpointIds.push(set.breakpointId)
      for (const location of set.locations ?? []) {
        logpoint.resolved.push({
          url: state.scripts.get(location.scriptId)?.url ?? input.file,
          line: location.lineNumber + 1,
          ...(location.columnNumber !== undefined && {
            column: location.columnNumber + 1,
          }),
          mapped: false,
        })
      }
    }
  } catch (error) {
    // Never leave a breakpoint behind that no logpoint can remove.
    for (const breakpointId of logpoint.breakpointIds) {
      await monitor.session.Debugger.removeBreakpoint({ breakpointId }).catch(
        () => {},
      )
    }
    throw error
  }
  state.logpoints.push(logpoint)
  monitor.setPinned('logpoints', true)
  return logpoint
}

export async function removeLogpoint(
  monitor: PageMonitor,
  id: string | undefined,
): Promise<Logpoint[]> {
  const state = logpointState(monitor)
  const removed = state.logpoints.filter(
    (lp) => id === undefined || lp.id === id,
  )
  for (const logpoint of removed) {
    for (const breakpointId of logpoint.breakpointIds) {
      await monitor.session.Debugger.removeBreakpoint({ breakpointId }).catch(
        () => {},
      )
    }
  }
  state.logpoints = state.logpoints.filter((lp) => !removed.includes(lp))
  monitor.setPinned('logpoints', state.logpoints.length > 0)
  if (state.logpoints.length === 0 && state.enabled) {
    await monitor.session.Debugger.disable().catch(() => {})
    monitor.markDisabled('Debugger')
    state.enabled = false
    state.scripts.clear()
  }
  return removed
}

export function listLogpoints(monitor: PageMonitor): Logpoint[] {
  return logpointState(monitor).logpoints
}

export function describeLogpoint(logpoint: Logpoint): string {
  const where = logpoint.resolved.length
    ? logpoint.resolved
        .map(
          (r) =>
            `${r.url}:${r.line}${r.column ? `:${r.column}` : ''}${r.mapped ? ' (source-mapped)' : ''}`,
        )
        .join(', ')
    : 'pending: no loaded script matches yet; it binds when one loads'
  return `${logpoint.id}: ${logpoint.file}:${logpoint.line} logs ${logpoint.expression} -> ${where}`
}
