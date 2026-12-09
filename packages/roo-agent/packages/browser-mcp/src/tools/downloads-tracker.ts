import { ExclusiveLane } from '@roo/browser-core/core/exclusive-lane'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { TabCaller } from '@roo/browser-core/core/tab-ownership'
import type {
  DownloadProgressEvent,
  DownloadWillBeginEvent,
} from '@roo/cdp-protocol/domains/browser'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { pageUiOf } from './page-ui-notes'
import { tabHeldByOther } from './tab-guard'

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
 *
 * Many agent runs share this one tracker. Each download remembers the tab it
 * came from (`originTabId`, from the event's frame id), so a run only sees and
 * collects downloads from its own tabs, the user's tabs, or of unknown origin;
 * never another running agent's. "Collected" is likewise per caller.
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
  /** Frame that started it (a tab's main frame id is its target id). */
  frameId?: string
  /**
   * Chrome tab the download came from, resolved when it began (the tab, or
   * the opener of a popup that downloaded and closed). Undefined: unknown,
   * e.g. a download started in a subframe or by the browser UI.
   */
  originTabId?: number
  /**
   * Callers this finished download has been handed to (`downloads wait`,
   * `download`), so each caller's next plain wait moves on to the next one.
   * The empty string stands for callers without an identity.
   */
  claimedBy: Set<string>
}

/** Which downloads a query may see; undefined accepts every download. */
export type DownloadFilter = (record: DownloadRecord) => boolean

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
  /**
   * Browser.setDownloadBehavior is browser-wide: two `download` calls that
   * each pointed it at their own folder would swap or reset each other's.
   * The lane gives one call at a time the window from its click until its
   * download finishes (Chromium settles a download's folder only some time
   * after it begins) or the call hands back.
   */
  private readonly captureLane = new ExclusiveLane(
    'The download folder',
    120_000,
  )

  constructor(
    private readonly browser: BrowserDomain,
    private readonly epoch: () => number = () => 0,
    /** Maps a frame id to the Chrome tab it belongs to, when known. */
    private readonly originOf: (frameId: string) => number | undefined = () =>
      undefined,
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
        frameId: event.frameId,
        originTabId: event.frameId ? this.originOf(event.frameId) : undefined,
        claimedBy: new Set(),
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

  /**
   * Runs `work` while downloads are saved into `downloadPath`, alone: other
   * callers queue (in order) until it finishes, and the browser default is
   * restored before the next one starts.
   */
  async withCapture<T>(
    downloadPath: string,
    work: () => Promise<T>,
    options: { signal?: AbortSignal; maxWaitMs?: number } = {},
  ): Promise<T> {
    return await this.captureLane.run(async () => {
      await this.captureInto(downloadPath)
      try {
        return await work()
      } finally {
        await this.restoreDefault().catch(() => {})
      }
    }, options)
  }

  /** The tab a download came from, resolving it again if it was unknown. */
  originTab(record: DownloadRecord): number | undefined {
    if (record.originTabId === undefined && record.frameId) {
      record.originTabId = this.originOf(record.frameId)
    }
    return record.originTabId
  }

  async cancel(guid: string): Promise<void> {
    await this.browser.cancelDownload({ guid })
  }

  cursor(): number {
    return this.nextSeq
  }

  since(cursor: number, accept?: DownloadFilter): DownloadRecord[] {
    return this.list(accept).filter((record) => record.seq >= cursor)
  }

  /** Newest first. */
  list(accept?: DownloadFilter): DownloadRecord[] {
    return [...this.records.values()]
      .filter((record) => !accept || accept(record))
      .sort((a, b) => b.seq - a.seq)
  }

  get(guid: string): DownloadRecord | undefined {
    return this.records.get(guid)
  }

  /**
   * The oldest download no agent has collected yet, finished or not. A plain
   * `downloads wait` returns this, so a download that finished before the
   * wait was called is still found (no race between click and wait).
   */
  oldestUnclaimed(
    claimerId = '',
    accept?: DownloadFilter,
  ): DownloadRecord | undefined {
    return this.list(accept)
      .filter((record) => !record.claimedBy.has(claimerId))
      .sort((a, b) => a.seq - b.seq)[0]
  }

  /** Marks a finished download as collected; in-progress ones stay open. */
  claim(guid: string, claimerId = ''): void {
    const record = this.records.get(guid)
    if (record && record.state !== 'inProgress') record.claimedBy.add(claimerId)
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
    accept?: DownloadFilter,
  ): Promise<DownloadRecord | null> {
    const existing = this.since(cursor, accept).at(-1)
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
        if (record.seq >= cursor && (!accept || accept(record))) done(record)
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

const trackers = new WeakMap<object, DownloadTracker>()

/**
 * One tracker per browser connection, created on first use. Keyed by the
 * connection (`session.protocol`), not the session object: the server hands
 * each tool call a per-call proxy of the session, and a tracker per proxy
 * would forget every download between calls and pile up event listeners.
 * Returns undefined for test fakes that expose no root Browser domain.
 */
export function downloadsOf(
  session: BrowserSession,
): DownloadTracker | undefined {
  const protocol = (session as { protocol?: ProtocolApi }).protocol
  if (!protocol?.Browser) return undefined
  const existing = trackers.get(protocol)
  if (existing) return existing
  const tracker = new DownloadTracker(
    protocol.Browser,
    () =>
      typeof session.connectionEpoch === 'function'
        ? session.connectionEpoch()
        : 0,
    (frameId) => frameOriginTab(session, frameId),
  )
  trackers.set(protocol, tracker)
  return tracker
}

/**
 * The tab a download's frame belongs to: a registered tab whose main frame it
 * is, or the opener of a popup that frame is (a link that opens a tab which
 * downloads and closes again).
 */
function frameOriginTab(
  session: BrowserSession,
  frameId: string,
): number | undefined {
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const direct = pages?.getInfoByTarget?.(frameId)
  if (direct) return direct.tabId
  const popup = pageUiOf(session)
    ?.recentPopups()
    .find((record) => record.targetId === frameId)
  if (popup?.openerPageId === undefined) return undefined
  return pages?.getInfo?.(popup.openerPageId)?.tabId
}

/** Owner key a caller collects downloads under ('' without an identity). */
export function claimerOf(caller: TabCaller | undefined): string {
  return caller?.id ?? ''
}

/**
 * Downloads `caller` may see: everything except downloads that came from a
 * tab another agent is still working in. Without a caller, everything.
 */
export function visibleDownloads(
  session: BrowserSession,
  tracker: DownloadTracker,
  caller: TabCaller | undefined,
): DownloadFilter | undefined {
  if (!caller) return undefined
  return (record) => {
    const tabId = tracker.originTab(record)
    return tabId === undefined || !tabHeldByOther(session, caller, tabId)
  }
}

/** Downloads started from `pageId` (or of unknown origin). */
export function downloadsFromPage(
  session: BrowserSession,
  tracker: DownloadTracker,
  pageId: number,
): DownloadFilter {
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const tabId = pages?.getInfo?.(pageId)?.tabId
  return (record) => {
    const origin = tracker.originTab(record)
    return origin === undefined || tabId === undefined || origin === tabId
  }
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

export function formatDownload(record: DownloadRecord, claimerId = ''): string {
  const size = record.totalBytes
    ? `${formatBytes(record.receivedBytes)} of ${formatBytes(record.totalBytes)}`
    : formatBytes(record.receivedBytes)
  const where = record.filePath ? ` -> ${record.filePath}` : ''
  return `${record.guid}: ${JSON.stringify(record.suggestedFilename)} ${record.state} (${size})${where}${record.claimedBy.has(claimerId) ? ' [collected]' : ''}`
}
