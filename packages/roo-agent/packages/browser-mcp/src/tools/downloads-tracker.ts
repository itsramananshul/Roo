import type { BrowserSession } from '@roo/browser-core/core/session'
import type {
  DownloadProgressEvent,
  DownloadWillBeginEvent,
} from '@roo/cdp-protocol/domains/browser'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'

/**
 * Browser-wide download bookkeeping for the `download` and `downloads` tools
 * and act's "download started" note.
 *
 * Browser.setDownloadBehavior with eventsEnabled makes Chromium report every
 * download in the default browser context (the user's too) as
 * Browser.downloadWillBegin / downloadProgress on the root CDP session. The
 * `default` behavior leaves where and how files are saved to the browser; the
 * `download` tool briefly switches to `allow` + a private folder and switches
 * back. Overrides are per CDP client and Chromium drops them when this
 * connection closes, so the tracker re-enables events after a reconnect.
 */

export type DownloadState = DownloadProgressEvent['state']

export interface DownloadRecord {
  guid: string
  url: string
  suggestedFilename: string
  state: DownloadState
  receivedBytes: number
  totalBytes: number
  /** Final path; Chromium reports it with the completed progress event. */
  filePath?: string
  startedAt: number
  finishedAt?: number
  seq: number
  /**
   * Set once a finished download has been handed to an agent (`downloads
   * wait`, `download`), so the next plain wait moves on to the next one.
   */
  claimed?: boolean
}

type BrowserDomain = Pick<
  ProtocolApi['Browser'],
  'setDownloadBehavior' | 'cancelDownload' | 'on'
>

const MAX_RECORDS = 100

export class DownloadTracker {
  private readonly records = new Map<string, DownloadRecord>()
  private readonly listeners = new Set<(record: DownloadRecord) => void>()
  private nextSeq = 1
  private enabledEpoch = -1

  constructor(
    private readonly browser: BrowserDomain,
    private readonly epoch: () => number = () => 0,
  ) {
    browser.on('downloadWillBegin', (event: DownloadWillBeginEvent) => {
      const record: DownloadRecord = {
        guid: event.guid,
        url: event.url,
        suggestedFilename: event.suggestedFilename,
        state: 'inProgress',
        receivedBytes: 0,
        totalBytes: 0,
        startedAt: Date.now(),
        seq: this.nextSeq++,
      }
      this.records.set(event.guid, record)
      this.trim()
      this.emit(record)
    })
    browser.on('downloadProgress', (event: DownloadProgressEvent) => {
      const record = this.records.get(event.guid)
      if (!record) return
      record.state = event.state
      record.receivedBytes = event.receivedBytes ?? record.receivedBytes
      record.totalBytes = event.totalBytes ?? record.totalBytes
      if (event.filePath) record.filePath = event.filePath
      if (event.state !== 'inProgress') record.finishedAt = Date.now()
      this.emit(record)
    })
  }

  /** Turns on download events (browser default saving) once per connection. */
  async ensureEvents(): Promise<void> {
    const epoch = this.epoch()
    if (this.enabledEpoch === epoch) return
    await this.browser.setDownloadBehavior({
      behavior: 'default',
      eventsEnabled: true,
    })
    this.enabledEpoch = epoch
  }

  /** Saves into `downloadPath` until restoreDefault(); used by `download`. */
  async captureInto(downloadPath: string): Promise<void> {
    await this.browser.setDownloadBehavior({
      behavior: 'allow',
      downloadPath,
      eventsEnabled: true,
    })
    this.enabledEpoch = this.epoch()
  }

  async restoreDefault(): Promise<void> {
    await this.browser.setDownloadBehavior({
      behavior: 'default',
      eventsEnabled: true,
    })
  }

  async cancel(guid: string): Promise<void> {
    await this.browser.cancelDownload({ guid })
  }

  cursor(): number {
    return this.nextSeq
  }

  since(cursor: number): DownloadRecord[] {
    return this.list().filter((record) => record.seq >= cursor)
  }

  /** Newest first. */
  list(): DownloadRecord[] {
    return [...this.records.values()].sort((a, b) => b.seq - a.seq)
  }

  get(guid: string): DownloadRecord | undefined {
    return this.records.get(guid)
  }

  /**
   * The oldest download no agent has collected yet, finished or not. A plain
   * `downloads wait` returns this, so a download that finished before the
   * wait was called is still found (no race between click and wait).
   */
  oldestUnclaimed(): DownloadRecord | undefined {
    return [...this.records.values()]
      .filter((record) => !record.claimed)
      .sort((a, b) => a.seq - b.seq)[0]
  }

  /** Marks a finished download as collected; in-progress ones stay open. */
  claim(guid: string): void {
    const record = this.records.get(guid)
    if (record && record.state !== 'inProgress') record.claimed = true
  }

  /**
   * Resolves with the first download that begins at or after `cursor`, or
   * null once `checkInMs` passes without one. The null is a progress report,
   * not a cancellation: the tracker keeps recording, so a download that
   * starts later is still found by `since(cursor)` or another wait.
   * Undefined `checkInMs` waits until a download starts or `signal` aborts.
   */
  waitForStart(
    cursor: number,
    checkInMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<DownloadRecord | null> {
    const existing = this.since(cursor).at(-1)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const done = (value: DownloadRecord | null, error?: unknown) => {
        if (timer !== undefined) clearTimeout(timer)
        this.listeners.delete(onRecord)
        signal?.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve(value)
      }
      const onRecord = (record: DownloadRecord) => {
        if (record.seq >= cursor) done(record)
      }
      const onAbort = () => done(null, abortReason(signal))
      const timer =
        checkInMs === undefined
          ? undefined
          : setTimeout(() => done(null), checkInMs)
      this.listeners.add(onRecord)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Resolves when the download completes or is canceled. There is no time
   * limit: a large download may take as long as it takes, and the user stops
   * the wait by stopping the agent (the abort signal). With `checkInMs` (the
   * MCP client's call budget) it may instead resolve with the record still
   * `inProgress`; the download carries on and a later wait picks it up.
   */
  waitForFinish(
    guid: string,
    signal?: AbortSignal,
    checkInMs?: number,
  ): Promise<DownloadRecord> {
    const current = this.records.get(guid)
    if (current && current.state !== 'inProgress') {
      return Promise.resolve(current)
    }
    return new Promise((resolve, reject) => {
      const done = (value: DownloadRecord | null, error?: unknown) => {
        if (timer !== undefined) clearTimeout(timer)
        this.listeners.delete(onRecord)
        signal?.removeEventListener('abort', onAbort)
        if (value) resolve(value)
        else reject(error)
      }
      const onRecord = (record: DownloadRecord) => {
        if (record.guid === guid && record.state !== 'inProgress') {
          done(record)
        }
      }
      const onAbort = () => done(null, abortReason(signal))
      const timer =
        checkInMs === undefined
          ? undefined
          : setTimeout(() => {
              const record = this.records.get(guid)
              if (record) done(record)
              else
                done(null, new Error(`download ${guid} is no longer tracked`))
            }, checkInMs)
      this.listeners.add(onRecord)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private emit(record: DownloadRecord): void {
    for (const listener of [...this.listeners]) listener(record)
  }

  private trim(): void {
    if (this.records.size <= MAX_RECORDS) return
    const oldest = [...this.records.values()].sort((a, b) => a.seq - b.seq)
    for (const record of oldest) {
      if (this.records.size <= MAX_RECORDS) break
      if (record.state !== 'inProgress') this.records.delete(record.guid)
    }
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

const trackers = new WeakMap<BrowserSession, DownloadTracker>()

/**
 * One tracker per BrowserSession, created on first use. Returns undefined for
 * test fakes that expose no root Browser domain.
 */
export function downloadsOf(
  session: BrowserSession,
): DownloadTracker | undefined {
  const existing = trackers.get(session)
  if (existing) return existing
  const protocol = (session as { protocol?: ProtocolApi }).protocol
  if (!protocol?.Browser) return undefined
  const tracker = new DownloadTracker(protocol.Browser, () =>
    typeof session.connectionEpoch === 'function'
      ? session.connectionEpoch()
      : 0,
  )
  trackers.set(session, tracker)
  return tracker
}

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

export function formatDownload(record: DownloadRecord): string {
  const size = record.totalBytes
    ? `${formatBytes(record.receivedBytes)} of ${formatBytes(record.totalBytes)}`
    : formatBytes(record.receivedBytes)
  const where = record.filePath ? ` -> ${record.filePath}` : ''
  return `${record.guid}: ${JSON.stringify(record.suggestedFilename)} ${record.state} (${size})${where}${record.claimed ? ' [collected]' : ''}`
}
