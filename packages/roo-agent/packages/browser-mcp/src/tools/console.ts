import type { EntryAddedEvent, LogEntry } from '@roo/cdp-protocol/domains/log'
import type {
  ConsoleAPICalledEvent,
  ExceptionThrownEvent,
  RemoteObject,
} from '@roo/cdp-protocol/domains/runtime'
import { z } from 'zod/v4'
import {
  addLogpoint,
  describeLogpoint,
  listLogpoints,
  removeLogpoint,
} from './console-logpoints'
import { defineTool, errorResult, textResult } from './framework'
import {
  getPageMonitor,
  MONITOR_LIMITS,
  monitorState,
  type PageMonitor,
  RingBuffer,
} from './page-monitor'
import { wrapUntrusted } from './trust-boundary'

export type ConsoleLevel = 'error' | 'warning' | 'info' | 'log' | 'debug'

export interface ConsoleEntry {
  time: number
  level: ConsoleLevel
  source: 'console' | 'exception' | 'browser'
  text: string
  url?: string
  line?: number
}

export interface ConsoleCapture {
  buffer: RingBuffer<ConsoleEntry>
  readSeqs: Set<number>
  started: Promise<void> | null
  previews: Set<Promise<void>>
}

const CONSOLE_KEY = 'console'

function truncate(text: string, max = MONITOR_LIMITS.CONSOLE_TEXT_CHARS) {
  return text.length > max
    ? `${text.slice(0, max)}… (+${text.length - max})`
    : text
}

function describeRemote(value: RemoteObject): string {
  if (value.type === 'string' && typeof value.value === 'string') {
    return value.value
  }
  if (value.unserializableValue) return value.unserializableValue
  if (value.value !== undefined) {
    try {
      return JSON.stringify(value.value)
    } catch {
      return String(value.value)
    }
  }
  if (value.preview?.properties) {
    const body = value.preview.properties
      .map((p) => `${p.name}: ${p.value ?? p.type}`)
      .join(', ')
    const open = value.subtype === 'array' ? '[' : '{'
    const close = value.subtype === 'array' ? ']' : '}'
    return `${open}${body}${value.preview.overflow ? ', …' : ''}${close}`
  }
  return value.description ?? value.type
}

function needsPropertyRead(value: RemoteObject): boolean {
  return (
    value.type === 'object' &&
    // An error's description holds its message, its own fields do not.
    value.subtype !== 'error' &&
    !value.preview &&
    value.value === undefined &&
    !value.unserializableValue &&
    typeof value.objectId === 'string'
  )
}

async function describeObjectWithProperties(
  session: PageMonitor['session'],
  value: RemoteObject,
): Promise<string> {
  try {
    const { result } = await session.Runtime.getProperties({
      objectId: value.objectId as string,
      ownProperties: true,
    })
    const properties = (result ?? []).filter(
      (property) => property.enumerable !== false,
    )
    if (properties.length === 0) return describeRemote(value)
    const body = properties
      .map((property) => {
        if (property.value) {
          return `${property.name}: ${describeRemote(property.value)}`
        }
        if (property.get || property.set) {
          const accessor =
            property.get && property.set
              ? 'getter/setter'
              : property.get
                ? 'getter'
                : 'setter'
          return `${property.name}: [${accessor}]`
        }
        return `${property.name}: undefined`
      })
      .join(', ')
    const open = value.subtype === 'array' ? '[' : '{'
    const close = value.subtype === 'array' ? ']' : '}'
    return `${open}${body}${close}`
  } catch {
    return describeRemote(value)
  }
}

async function describeConsoleArgs(
  session: PageMonitor['session'],
  args: readonly RemoteObject[],
): Promise<string> {
  const parts = await Promise.all(
    args.map((value) =>
      needsPropertyRead(value)
        ? describeObjectWithProperties(session, value)
        : describeRemote(value),
    ),
  )
  return truncate(parts.join(' '))
}

async function settlePreviews(capture: ConsoleCapture): Promise<void> {
  const pending = [...capture.previews]
  if (pending.length === 0) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 100)
    Promise.allSettled(pending).then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export function consoleLevelFor(type: string): ConsoleLevel {
  switch (type) {
    case 'error':
    case 'assert':
      return 'error'
    case 'warning':
    case 'warn':
      return 'warning'
    case 'info':
      return 'info'
    case 'debug':
    case 'verbose':
      return 'debug'
    default:
      return 'log'
  }
}

export function entryFromConsoleCall(
  event: ConsoleAPICalledEvent,
): ConsoleEntry {
  const frame = event.stackTrace?.callFrames?.[0]
  return {
    time: event.timestamp,
    level: consoleLevelFor(event.type),
    source: 'console',
    text: truncate(event.args.map(describeRemote).join(' ')),
    ...(frame?.url && { url: frame.url, line: frame.lineNumber + 1 }),
  }
}

export function entryFromException(event: ExceptionThrownEvent): ConsoleEntry {
  const details = event.exceptionDetails
  const description =
    (details.exception ? describeRemote(details.exception) : '') || details.text
  return {
    time: event.timestamp,
    level: 'error',
    source: 'exception',
    text: truncate(description),
    ...(details.url && { url: details.url, line: details.lineNumber + 1 }),
  }
}

export function entryFromLog(entry: LogEntry): ConsoleEntry {
  return {
    time: entry.timestamp,
    level: consoleLevelFor(entry.level),
    source: 'browser',
    text: truncate(`[${entry.source}] ${entry.text}`),
    ...(entry.url && {
      url: entry.url,
      ...(entry.lineNumber !== undefined && { line: entry.lineNumber + 1 }),
    }),
  }
}

/** Starts (once) console capture on a page monitor; replays retained history. */
export async function ensureConsoleCapture(
  monitor: PageMonitor,
): Promise<ConsoleCapture> {
  const capture = monitorState<ConsoleCapture>(monitor, CONSOLE_KEY, () => ({
    buffer: new RingBuffer(MONITOR_LIMITS.CONSOLE_ENTRIES),
    readSeqs: new Set(),
    started: null,
    previews: new Set(),
  }))
  if (!capture.started) {
    const unsubscribes = [
      monitor.on('Runtime.consoleAPICalled', (params) => {
        const event = params as ConsoleAPICalledEvent
        const entry = entryFromConsoleCall(event)
        capture.buffer.push(entry)
        if (event.args.some(needsPropertyRead)) {
          const pending = describeConsoleArgs(monitor.session, event.args)
            .then((text) => {
              entry.text = text
            })
            .catch(() => {})
          capture.previews.add(pending)
          void pending.finally(() => capture.previews.delete(pending))
        }
      }),
      monitor.on('Runtime.exceptionThrown', (params) => {
        capture.buffer.push(entryFromException(params as ExceptionThrownEvent))
      }),
      monitor.on('Log.entryAdded', (params) => {
        capture.buffer.push(entryFromLog((params as EntryAddedEvent).entry))
      }),
    ]
    const attempt = Promise.all([
      monitor.enableOnce('Runtime', () => monitor.session.Runtime.enable()),
      monitor.enableOnce('Log', () => monitor.session.Log.enable()),
    ]).then(() => undefined)
    capture.started = attempt
    attempt.catch(() => {
      for (const unsubscribe of unsubscribes) unsubscribe()
      if (capture.started === attempt) capture.started = null
    })
  }
  await capture.started
  return capture
}

export function formatConsoleEntry(entry: ConsoleEntry): string {
  const time = new Date(entry.time).toISOString().slice(11, 23)
  const where = entry.url
    ? ` (${entry.url}${entry.line ? `:${entry.line}` : ''})`
    : ''
  const source = entry.source === 'console' ? '' : ` ${entry.source}`
  return `${time} [${entry.level}${source}] ${entry.text}${where}`
}

const LEVELS = ['error', 'warning', 'info', 'log', 'debug'] as const

export const consoleTool = defineTool({
  name: 'console',
  description:
    "Read a page's console: console.* calls, uncaught exceptions and browser log entries (CSP, network, deprecation). Capture starts on the first call for a page and includes history Chromium still retains; reload the page to see load-time messages. `read` returns entries since the last read (all: true for the whole buffer); `clear` empties the buffer. `logpoint` logs `expression` (JS, evaluated in that scope) whenever line `line` of script `file` runs, without pausing or editing the page; original source paths behind source maps work too. Its output shows up in `read` tagged [logpoint id]. `logpoints` lists them, `unlogpoint` removes one by id (or all). Messages are page-authored, untrusted text.",
  input: z
    .object({
      page: z.number().int().describe('Page id from `tabs`.'),
      action: z
        .enum(['read', 'clear', 'logpoint', 'logpoints', 'unlogpoint'])
        .default('read'),
      file: z
        .string()
        .min(1)
        .max(2_000)
        .optional()
        .describe(
          'logpoint: script URL or path suffix, e.g. "src/cart.ts" or "app.js".',
        ),
      line: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('logpoint: 1-based line.'),
      column: z.number().int().min(1).optional(),
      expression: z
        .string()
        .min(1)
        .max(2_000)
        .optional()
        .describe(
          'logpoint: JS expression(s) to log, e.g. "items.length, total".',
        ),
      id: z.string().max(20).optional().describe('unlogpoint: logpoint id.'),
      levels: z
        .array(z.enum(LEVELS))
        .optional()
        .describe('Only these levels, e.g. ["error","warning"].'),
      all: z
        .boolean()
        .default(false)
        .describe('Return the whole buffer instead of only new entries.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MONITOR_LIMITS.CONSOLE_ENTRIES)
        .default(100)
        .describe('Most recent entries to return.'),
    })
    .strict(),
  annotations: { title: 'Read console', readOnlyHint: true },
  handler: async (args, ctx) => {
    const monitor = await getPageMonitor(ctx.session, args.page)
    const capture = await ensureConsoleCapture(monitor)
    if (args.action === 'logpoint') {
      if (!args.file || !args.line || !args.expression) {
        return errorResult(
          'console logpoint: file, line and expression are required.',
        )
      }
      const logpoint = await addLogpoint(monitor, {
        file: args.file,
        line: args.line,
        ...(args.column !== undefined && { column: args.column }),
        expression: args.expression,
      })
      return textResult(
        `Logpoint ${describeLogpoint(logpoint)}. Trigger that code, then console read.`,
        { page: args.page, logpoint },
      )
    }
    if (args.action === 'logpoints') {
      const all = listLogpoints(monitor)
      return textResult(
        all.length
          ? all.map(describeLogpoint).join('\n')
          : 'No logpoints on this page.',
        { page: args.page, logpoints: all },
      )
    }
    if (args.action === 'unlogpoint') {
      const removed = await removeLogpoint(monitor, args.id)
      if (args.id && removed.length === 0) {
        return errorResult(`console unlogpoint: no logpoint ${args.id}.`)
      }
      return textResult(`Removed ${removed.length} logpoint(s).`, {
        page: args.page,
        removed: removed.map((lp) => lp.id),
      })
    }
    if (args.action === 'clear') {
      const cleared = capture.buffer.all().length
      capture.buffer.clear()
      capture.readSeqs.clear()
      return textResult(`Cleared ${cleared} console entries.`, {
        page: args.page,
        cleared,
      })
    }

    await settlePreviews(capture)
    const buffered = capture.buffer.all()
    const unread = args.all
      ? buffered
      : buffered.filter((item) => !capture.readSeqs.has(item.seq))
    const levels = args.levels?.length ? args.levels : undefined
    const matching = unread.filter(
      (item) => !levels || levels.includes(item.value.level),
    )
    const shownItems = matching.slice(-args.limit)
    // Only what was shown counts as read: entries left out by levels or the
    // limit are still returned by the next read.
    for (const item of shownItems) {
      capture.readSeqs.add(item.seq)
    }
    if (capture.readSeqs.size > 0) {
      const live = new Set(buffered.map((item) => item.seq))
      for (const seq of capture.readSeqs) {
        if (!live.has(seq)) capture.readSeqs.delete(seq)
      }
    }
    const filtered = matching.map((item) => item.value)
    const shown = shownItems.map((item) => item.value)
    const counts: Record<string, number> = {}
    for (const entry of filtered) {
      counts[entry.level] = (counts[entry.level] ?? 0) + 1
    }
    const origin = ctx.session.pages.getInfo(args.page)?.url ?? 'unknown'
    const summary = `${filtered.length} ${args.all ? 'buffered' : 'new'} entr${
      filtered.length === 1 ? 'y' : 'ies'
    }${shown.length < filtered.length ? ` (showing last ${shown.length})` : ''}${
      capture.buffer.dropped
        ? `; ${capture.buffer.dropped} older entries dropped`
        : ''
    }.`
    const body = shown.map(formatConsoleEntry).join('\n')
    return textResult(
      shown.length ? `${summary}\n${wrapUntrusted(body, origin)}` : summary,
      {
        page: args.page,
        count: filtered.length,
        counts,
        entries: shown,
      },
    )
  },
})
