import type {
  Headers,
  LoadingFailedEvent,
  LoadingFinishedEvent,
  RequestWillBeSentEvent,
  ResponseReceivedEvent,
} from '@roo/cdp-protocol/domains/network'
import { MONITOR_LIMITS, monitorState, type PageMonitor } from './page-monitor'

/** Header names whose values never leave the tool (requests or responses). */
export const REDACTED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
])

export const REDACTED_VALUE = '[redacted]'

/** Chrome-side buffers so Network.getResponseBody works after load. */
const NETWORK_BUFFER_BYTES = {
  TOTAL: 50 * 1024 * 1024,
  PER_RESOURCE: 10 * 1024 * 1024,
} as const

const POST_DATA_MAX_CHARS = 10_000

export interface NetworkEntry {
  requestId: string
  url: string
  method: string
  type: string
  wallTime: number
  /** Monotonic seconds, for durations. */
  startTimestamp: number
  endTimestamp?: number
  requestHeaders: Record<string, string>
  postData?: string
  /** `postData` is cut or missing although the request had a body. */
  postDataIncomplete?: boolean
  status?: number
  statusText?: string
  mimeType?: string
  protocol?: string
  remoteAddress?: string
  responseHeaders?: Record<string, string>
  encodedDataLength?: number
  fromCache?: boolean
  failed?: string
  finished: boolean
  redirectedTo?: string
}

export interface NetworkCapture {
  active: boolean
  entries: Map<string, NetworkEntry>
  order: string[]
  dropped: number
  startedAt?: number
  listening: boolean
  /** Next number for a kept redirect hop; never reused within a capture. */
  nextHop: number
}

export function redactHeaders(
  headers: Headers | Record<string, unknown> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    out[name] = REDACTED_HEADERS.has(name.toLowerCase())
      ? REDACTED_VALUE
      : String(value)
  }
  return out
}

function storeEntry(capture: NetworkCapture, key: string, entry: NetworkEntry) {
  if (!capture.entries.has(key)) capture.order.push(key)
  capture.entries.set(key, entry)
  while (capture.order.length > MONITOR_LIMITS.NETWORK_ENTRIES) {
    const oldest = capture.order.shift()
    if (oldest) capture.entries.delete(oldest)
    capture.dropped++
  }
}

/** Applies one CDP Network event to the capture. Exported for tests. */
export function applyNetworkEvent(
  capture: NetworkCapture,
  method: string,
  params: unknown,
): void {
  if (!capture.active) return
  switch (method) {
    case 'Network.requestWillBeSent': {
      const event = params as RequestWillBeSentEvent
      const previous = capture.entries.get(event.requestId)
      if (previous && event.redirectResponse) {
        // Keep the redirect hop as its own entry, then reuse the id for the next hop.
        const hopKey = `${event.requestId}#hop${capture.nextHop++}`
        storeEntry(capture, hopKey, {
          ...previous,
          ...responseFields(event.redirectResponse),
          endTimestamp: event.timestamp,
          finished: true,
          redirectedTo: event.request.url,
        })
        capture.order = capture.order.filter((key) => key !== event.requestId)
        capture.entries.delete(event.requestId)
      }
      const postData = event.request.postData
      storeEntry(capture, event.requestId, {
        requestId: event.requestId,
        url: event.request.url,
        method: event.request.method,
        type: event.type ?? 'Other',
        wallTime: event.wallTime,
        startTimestamp: event.timestamp,
        requestHeaders: redactHeaders(event.request.headers),
        ...(postData !== undefined && {
          postData:
            postData.length > POST_DATA_MAX_CHARS
              ? `${postData.slice(0, POST_DATA_MAX_CHARS)}… (truncated)`
              : postData,
        }),
        ...((postData === undefined
          ? event.request.hasPostData
          : postData.length > POST_DATA_MAX_CHARS) && {
          postDataIncomplete: true,
        }),
        finished: false,
      })
      return
    }
    case 'Network.responseReceived': {
      const event = params as ResponseReceivedEvent
      const entry = capture.entries.get(event.requestId)
      if (!entry) return
      Object.assign(entry, responseFields(event.response), {
        type: event.type ?? entry.type,
      })
      return
    }
    case 'Network.loadingFinished': {
      const event = params as LoadingFinishedEvent
      const entry = capture.entries.get(event.requestId)
      if (!entry) return
      entry.finished = true
      entry.endTimestamp = event.timestamp
      entry.encodedDataLength = event.encodedDataLength
      return
    }
    case 'Network.loadingFailed': {
      const event = params as LoadingFailedEvent
      const entry = capture.entries.get(event.requestId)
      if (!entry) return
      entry.finished = true
      entry.endTimestamp = event.timestamp
      entry.failed = event.blockedReason
        ? `${event.errorText} (blocked: ${event.blockedReason})`
        : event.canceled
          ? `${event.errorText} (canceled)`
          : event.errorText
      return
    }
  }
}

function responseFields(response: ResponseReceivedEvent['response']) {
  return {
    status: response.status,
    statusText: response.statusText,
    mimeType: response.mimeType,
    protocol: response.protocol,
    responseHeaders: redactHeaders(response.headers),
    fromCache: Boolean(response.fromDiskCache || response.fromServiceWorker),
    ...(response.remoteIPAddress && {
      remoteAddress: `${response.remoteIPAddress}:${response.remotePort ?? ''}`,
    }),
  }
}

export function createNetworkCapture(): NetworkCapture {
  return {
    active: false,
    entries: new Map(),
    order: [],
    dropped: 0,
    listening: false,
    nextHop: 0,
  }
}

export function networkCaptureFor(monitor: PageMonitor): NetworkCapture {
  return monitorState(monitor, 'network', createNetworkCapture)
}

const NETWORK_EVENTS = [
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
] as const

export async function startNetworkCapture(
  monitor: PageMonitor,
): Promise<NetworkCapture> {
  const capture = networkCaptureFor(monitor)
  if (!capture.listening) {
    for (const event of NETWORK_EVENTS) {
      monitor.on(event, (params) => applyNetworkEvent(capture, event, params))
    }
    capture.listening = true
  }
  capture.entries.clear()
  capture.order = []
  capture.dropped = 0
  capture.nextHop = 0
  capture.active = true
  capture.startedAt = Date.now()
  monitor.setPinned('network-capture', true)
  await enableNetworkDomain(monitor)
  return capture
}

/**
 * Enables Network on the monitor session once, with the capture buffers. All
 * users go through here so whichever enables first sets the same buffers.
 */
export async function enableNetworkDomain(monitor: PageMonitor): Promise<void> {
  await monitor.enableOnce('Network', () =>
    monitor.session.Network.enable({
      maxTotalBufferSize: NETWORK_BUFFER_BYTES.TOTAL,
      maxResourceBufferSize: NETWORK_BUFFER_BYTES.PER_RESOURCE,
    }),
  )
}

/**
 * The complete body a captured request was sent with, or null when only a
 * part of it is known. The capture itself keeps no more than the start.
 */
export async function fullPostData(
  monitor: PageMonitor,
  entry: NetworkEntry,
): Promise<string | undefined | null> {
  if (!entry.postDataIncomplete) return entry.postData
  try {
    const { postData, base64Encoded } =
      await monitor.session.Network.getRequestPostData({
        requestId: entry.requestId,
      })
    // Bytes that are not text cannot be sent again as text.
    if (base64Encoded || !postData) return null
    // A redirect reuses the id, so make sure this is the same body.
    const start = entry.postData?.slice(0, POST_DATA_MAX_CHARS) ?? ''
    return postData.startsWith(start) ? postData : null
  } catch {
    return null
  }
}

export async function stopNetworkCapture(
  monitor: PageMonitor,
): Promise<NetworkCapture> {
  const capture = networkCaptureFor(monitor)
  // Stop recording only. The Network domain stays enabled: other tools rely
  // on it (emulate's throttling and extra headers are dropped by
  // Network.disable), and leaving it on costs nothing once nobody records.
  capture.active = false
  monitor.setPinned('network-capture', false)
  return capture
}

export interface NetworkFilter {
  urlContains?: string
  type?: string
  status?: number | 'failed' | 'error'
  method?: string
}

export function filterEntries(
  capture: NetworkCapture,
  filter: NetworkFilter,
): NetworkEntry[] {
  const needle = filter.urlContains?.toLowerCase()
  return capture.order
    .map((key) => capture.entries.get(key))
    .filter((entry): entry is NetworkEntry => entry !== undefined)
    .filter((entry) => {
      if (needle && !entry.url.toLowerCase().includes(needle)) return false
      if (filter.type && entry.type.toLowerCase() !== filter.type.toLowerCase())
        return false
      if (filter.method && entry.method !== filter.method.toUpperCase())
        return false
      if (filter.status === 'failed') return Boolean(entry.failed)
      if (filter.status === 'error')
        return Boolean(entry.failed) || (entry.status ?? 0) >= 400
      if (typeof filter.status === 'number')
        return entry.status === filter.status
      return true
    })
}

function headerList(headers: Record<string, string> | undefined) {
  return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }))
}

/**
 * Builds a HAR 1.2 document from captured entries (headers already redacted).
 * It holds no bodies: what a form sends can include a typed password, and the
 * file is meant to be passed on.
 */
export function buildHar(
  entries: readonly NetworkEntry[],
  creatorVersion = '1',
): Record<string, unknown> {
  return {
    log: {
      version: '1.2',
      creator: { name: 'Roo network tool', version: creatorVersion },
      pages: [],
      entries: entries.map((entry) => {
        const url = safeUrl(entry.url)
        const time =
          entry.endTimestamp !== undefined
            ? Math.max(0, (entry.endTimestamp - entry.startTimestamp) * 1000)
            : -1
        return {
          startedDateTime: new Date(entry.wallTime * 1000).toISOString(),
          time: time < 0 ? 0 : time,
          request: {
            method: entry.method,
            url: entry.url,
            httpVersion: entry.protocol ?? 'unknown',
            cookies: [],
            headers: headerList(entry.requestHeaders),
            queryString: url
              ? [...url.searchParams].map(([name, value]) => ({ name, value }))
              : [],
            headersSize: -1,
            bodySize: entry.postDataIncomplete
              ? -1
              : (entry.postData?.length ?? 0),
          },
          response: {
            status: entry.status ?? 0,
            statusText: entry.statusText ?? entry.failed ?? '',
            httpVersion: entry.protocol ?? 'unknown',
            cookies: [],
            headers: headerList(entry.responseHeaders),
            content: {
              size: entry.encodedDataLength ?? -1,
              mimeType: entry.mimeType ?? '',
            },
            redirectURL: entry.redirectedTo ?? '',
            headersSize: -1,
            bodySize: entry.encodedDataLength ?? -1,
          },
          cache: {},
          timings: { send: 0, wait: time < 0 ? -1 : time, receive: 0 },
          ...(entry.remoteAddress && {
            serverIPAddress: serverAddress(entry.remoteAddress),
          }),
          _resourceType: entry.type,
          ...(entry.failed && { _error: entry.failed }),
        }
      }),
    },
  }
}

/** The host of an `address:port` pair, keeping IPv6 brackets when present. */
function serverAddress(remoteAddress: string): string {
  if (remoteAddress.startsWith('[')) {
    const end = remoteAddress.indexOf(']')
    return end === -1 ? remoteAddress : remoteAddress.slice(0, end + 1)
  }
  const colon = remoteAddress.lastIndexOf(':')
  return colon === -1 ? remoteAddress : remoteAddress.slice(0, colon)
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}
