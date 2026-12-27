import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { ExclusiveLane } from '@roo/browser-core/core/exclusive-lane'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import type { TabCaller } from '@roo/browser-core/core/tab-ownership'
import type {
  DownloadProgressEvent,
  DownloadWillBeginEvent,
} from '@roo/cdp-protocol/domains/browser'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { getDownloadsDir } from '../documents/read-policy'
import {
  forgetCaptured,
  noteCaptured,
  returnLeftDownloads,
} from './capture-notes'
import {
  type FileIdentity,
  identityOf,
  isSameFile,
  moveDownload,
  moveFile,
  safeDownloadName,
  setFileAside,
} from './downloaded-file'
import { isWebPage } from './framed-addresses'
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
 * back. That is browser-wide, so a download of the user or of another agent
 * can land in the private folder too; it is moved to the user's download
 * folder when it finishes (see putWhereItBelongs). So the private folder is
 * set only for a moment after the click (captureMs): what the click starts
 * later arrives in the user's folder and is moved from there. Overrides are per CDP
 * client and Chromium drops them when this connection closes, so the tracker
 * re-enables events after a reconnect.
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
  /** Last time bytes arrived (or the download began). */
  progressAt: number
  /** True once Chromium sent a progress event (its folder is fixed by then). */
  reported?: boolean
  /**
   * All bytes are in, but the browser keeps the file behind its own warning
   * and Roo cannot release it (see DownloadTracker.release).
   */
  held?: boolean
  /** Began while `download` saved files in its own folder: is it that call's? */
  captured?: Promise<boolean>
  /** The folder of that `download` call. */
  captureFolder?: string
  /** The file this download wrote, to tell it from another at its path. */
  file?: FileIdentity
  /** The user is being asked about it: see setAside(). */
  aside?: boolean
  /** Where its file belongs, while it is under the name setAside() gave it. */
  asideFrom?: string
  /** The rename that is under way, if any. */
  moving?: Promise<void>
  /** From before a restart (restore()): never offered to an agent. */
  restored?: boolean
  /** Set by release(): nothing else may take it past the browser's warning. */
  mayKeep?: boolean
  /** Roo asked for it to be canceled; Chromium reports that as `canceled` too. */
  canceledByRoo?: boolean
  /** Roo canceled it for a read's hidden tab; agents are not shown these. */
  hiddenRead?: boolean
  finishedAt?: number
  /**
   * The agent this file belongs to: it surely started the download, and the
   * user has agreed to the file or need not be asked (server, RiskyDownloads).
   */
  agentId?: string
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
   * True once the browser connection dropped before Chromium reported this
   * download's end: what became of it is not known any more.
   */
  trackingLost?: boolean
  /** It kept the browser's temporary name because the rename failed. */
  renameFailed?: boolean
  /** Connection epoch the download began in. */
  epoch?: number
  /** Whether a website sent or made it, and not a page on this computer. */
  fromWebsite: boolean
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
  'setDownloadBehavior' | 'cancelDownload' | 'keepDownload' | 'on'
>

const MAX_RECORDS = 100

/** How long discard() waits for the browser to confirm a cancel. */
const DISCARD_WAIT_MS = 5_000

/**
 * A download that receives no bytes for this long is reported back to the
 * agent as stalled (still in progress, nothing cancelled): a stuck server or a
 * download held by a browser prompt otherwise kept `download`/`downloads wait`
 * waiting forever. A download that is receiving data is waited for without
 * any limit.
 */
export const DOWNLOAD_STALL_CHECK_IN_MS = 60_000
/** Overridable in tests only. */
export const downloadTiming = {
  stallCheckInMs: DOWNLOAD_STALL_CHECK_IN_MS,
  /**
   * A download whose bytes are all in finishes at once, unless the browser
   * holds it behind a warning. Nothing reports that, so it is told by this
   * much silence.
   */
  heldAfterMs: 2_000,
  /** How long after its click `download` keeps its own folder set. */
  captureMs: 3_000,
}

/** Milliseconds since an in-progress download last received data, when it is stalled. */
export function stalledForMs(
  record: DownloadRecord,
  now = Date.now(),
): number | undefined {
  if (record.state !== 'inProgress' || record.trackingLost) return undefined
  const idle = now - record.progressAt
  return record.held || idle >= downloadTiming.stallCheckInMs ? idle : undefined
}

export class DownloadTracker {
  private readonly records = new Map<string, DownloadRecord>()
  private readonly startListeners = new Set<(record: DownloadRecord) => void>()
  private readonly heldListeners = new Set<(record: DownloadRecord) => void>()
  private readonly heldTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly fileListeners = new Set<(record: DownloadRecord) => void>()
  private readonly listeners = new Set<(record: DownloadRecord) => void>()
  private nextSeq = 1
  private enabledEpoch = -1
  /**
   * Browser.setDownloadBehavior is browser-wide: two `download` calls that
   * each pointed it at their own folder would swap or reset each other's.
   * The lane gives one call at a time the window from its click until
   * Chromium has fixed its download's folder (waitForFolder), so a long or
   * stalled transfer does not keep other runs out.
   */
  private readonly captureLane = new ExclusiveLane(
    'The download folder',
    120_000,
  )
  /** Tells whether a download is the one the running capture is for. */
  private capturing:
    | { folder: string; isMine: (record: DownloadRecord) => Promise<boolean> }
    | undefined
  private readonly captureFolders = new Set<string>()
  /** Where ordinary downloads were saved, and how many of them. */
  private readonly ordinaryFolders = new Map<string, number>()
  /** The folder the user has set, when the server can tell. */
  folderOfUser: () => Promise<string | undefined> = async () => undefined

  constructor(
    private readonly browser: BrowserDomain,
    private readonly epoch: () => number = () => 0,
    /** Maps a frame id to the Chrome tab it belongs to, when known. */
    private readonly originOf: (frameId: string) => number | undefined = () =>
      undefined,
    /** The address of the page a frame id belongs to, when known. */
    private readonly pageOf: (frameId: string) => string | undefined = () =>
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
        progressAt: Date.now(),
        seq: this.nextSeq++,
        frameId: event.frameId,
        originTabId: event.frameId ? this.originOf(event.frameId) : undefined,
        epoch: this.epoch(),
        // A page can also make one itself (data:, blob:null); then it counts
        // who shows it.
        fromWebsite: [event.url, event.frameId && this.pageOf(event.frameId)]
          .filter((url) => url !== undefined)
          .some(isWebPage),
        claimedBy: new Set(),
      }
      this.records.set(event.guid, record)
      this.trim()
      this.noteCapture(record)
      for (const listener of this.startListeners) listener(record)
      this.emit(record)
    })
    browser.on('downloadProgress', (event: DownloadProgressEvent) => {
      const record = this.records.get(event.guid)
      if (!record) return
      if (event.state === 'completed' && event.filePath) {
        // Not finished before it is where it stays, and not held either.
        this.forgetHeldTimer(record.guid)
        record.reported = true
        record.file = identityOf(event.filePath)
        const folder = dirname(resolvePath(event.filePath))
        const inCapture = this.captureFolders.has(folder)
        if (!inCapture) {
          const saved = this.ordinaryFolders.get(folder) ?? 0
          this.ordinaryFolders.set(folder, saved + 1)
        }
        if (inCapture || record.captured || record.aside) {
          this.emit(record)
          record.moving = this.finishElsewhere(record, event, inCapture)
          return
        }
      }
      if (event.state === 'canceled') this.forgetCapture(record)
      this.progress(record, event)
    })
  }

  private noteCapture(record: DownloadRecord): void {
    if (!this.capturing) return
    const { folder, isMine } = this.capturing
    record.captureFolder = folder
    noteCaptured(folder, record.guid, record.suggestedFilename)
    record.captured = isMine(record).catch(() => false)
    void record.captured.then((mine) => {
      if (mine) this.forgetCapture(record)
    })
  }

  private forgetCapture({ captureFolder, guid }: DownloadRecord): void {
    if (captureFolder) forgetCaptured(captureFolder, guid)
  }

  /** Finishes a download whose file may not stay where the browser saved it. */
  private async finishElsewhere(
    record: DownloadRecord,
    event: DownloadProgressEvent,
    inCapture: boolean,
  ): Promise<void> {
    record.filePath = event.filePath
    if (event.filePath && (inCapture || record.captured)) {
      record.filePath = await this.putWhereItBelongs(
        record,
        event.filePath,
        inCapture,
      )
    }
    if (record.aside) await this.hide(record)
    this.progress(record, { ...event, filePath: record.filePath })
  }

  private progress(record: DownloadRecord, event: DownloadProgressEvent): void {
    record.reported = true
    if (
      event.state !== record.state ||
      (event.receivedBytes ?? record.receivedBytes) !== record.receivedBytes
    ) {
      record.progressAt = Date.now()
    }
    record.state = event.state
    record.receivedBytes = event.receivedBytes ?? record.receivedBytes
    record.totalBytes = event.totalBytes ?? record.totalBytes
    if (event.filePath) record.filePath = event.filePath
    if (event.state !== 'inProgress') record.finishedAt = Date.now()
    this.watchHeld(record)
    this.emit(record)
    if (record.filePath) this.emitFile(record)
  }

  /**
   * The user's download folder: the one they have set, or if that cannot be
   * told the one where most downloads have gone, else the usual one.
   */
  private async userFolder(): Promise<string> {
    const [most] = [...this.ordinaryFolders].sort(([, a], [, b]) => b - a)
    return (
      (await this.folderOfUser().catch(() => undefined)) ??
      most?.[0] ??
      (await getDownloadsDir())
    )
  }

  /** Downloads of the user that an earlier server could not put in place. */
  async returnLeftDownloads(): Promise<void> {
    await returnLeftDownloads(() => this.userFolder())
  }

  /**
   * The path of a file that finished while a `download` call waited for its
   * own: that one goes to the folder of the call, and no other one does.
   */
  private async putWhereItBelongs(
    record: DownloadRecord,
    filePath: string,
    inCapture: boolean,
  ): Promise<string> {
    const mine = (await record.captured) ?? false
    // allowAndName saves the file under its guid; give it back its own name.
    const savedAsGuid = basename(filePath) === record.guid
    const name = savedAsGuid
      ? safeDownloadName(record.suggestedFilename)
      : basename(filePath)
    if (mine === inCapture) {
      if (!savedAsGuid || name === basename(filePath)) {
        this.forgetCapture(record)
        return filePath
      }
      try {
        const folder = dirname(resolvePath(filePath))
        const path = await moveFile(filePath, join(folder, name))
        record.file = identityOf(path)
        this.forgetCapture(record)
        return path
      } catch {
        // The note stays, so a later server can still give it its name.
        record.renameFailed = true
        return filePath
      }
    }
    try {
      const path =
        mine && record.captureFolder
          ? await moveFile(filePath, join(record.captureFolder, name))
          : await moveDownload(filePath, await this.userFolder(), name)
      record.file = identityOf(path)
      this.forgetCapture(record)
      return path
    } catch {
      // Left where it is; its record says where that is.
      return filePath
    }
  }

  /**
   * Chromium reports download progress only on the connection that enabled
   * its events; one that was running when that connection dropped will never
   * report its end.
   */
  private markLostOnNewEpoch(epoch: number): void {
    if (this.enabledEpoch === -1 || this.enabledEpoch === epoch) return
    for (const record of this.records.values()) {
      if (
        record.state !== 'inProgress' ||
        record.trackingLost ||
        record.epoch === epoch
      ) {
        continue
      }
      record.trackingLost = true
      this.forgetHeldTimer(record.guid)
      this.emit(record)
    }
  }

  /** Turns on download events (browser default saving) once per connection. */
  async ensureEvents(): Promise<void> {
    const epoch = this.epoch()
    if (this.enabledEpoch === epoch) return
    await this.browser.setDownloadBehavior({
      behavior: 'default',
      eventsEnabled: true,
    })
    this.markLostOnNewEpoch(epoch)
    this.enabledEpoch = epoch
  }

  /** Saves into `downloadPath` until restoreDefault(); used by `download`. */
  async captureInto(downloadPath: string): Promise<void> {
    const epoch = this.epoch()
    await this.browser.setDownloadBehavior({
      behavior: 'allowAndName',
      downloadPath,
      eventsEnabled: true,
    })
    this.markLostOnNewEpoch(epoch)
    this.enabledEpoch = epoch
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
   * restored before the next one starts (or earlier, with restoreDefault). `isMine` says whether a download that
   * begins meanwhile is the one `work` is after; any other one is moved to the
   * user's download folder.
   */
  async withCapture<T>(
    downloadPath: string,
    isMine: (record: DownloadRecord) => Promise<boolean>,
    work: () => Promise<T>,
    options: { signal?: AbortSignal; maxWaitMs?: number } = {},
  ): Promise<T> {
    return await this.captureLane.run(async () => {
      this.captureFolders.add(resolvePath(downloadPath))
      this.capturing = { folder: downloadPath, isMine }
      try {
        await this.captureInto(downloadPath)
        return await work()
      } finally {
        await this.restoreDefault().catch(() => {})
        this.capturing = undefined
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
    const record = this.records.get(guid)
    if (record) record.canceledByRoo = true
    await this.browser.cancelDownload({ guid })
  }

  /** Cancels a download started by a read's hidden tab, unlisted for agents. */
  async cancelHidden(guid: string): Promise<void> {
    const record = this.records.get(guid)
    if (record) {
      record.canceledByRoo = true
      record.hiddenRead = true
    }
    await this.browser.cancelDownload({ guid })
  }

  /** Calls `listener` for every download, whoever started it, as it begins. */
  onStart(listener: (record: DownloadRecord) => void): void {
    this.startListeners.add(listener)
  }

  /**
   * Calls `listener` when the browser seems to hold a download that nobody
   * has released: all bytes are in, but it does not finish.
   */
  onHeld(listener: (record: DownloadRecord) => void): void {
    this.heldListeners.add(listener)
  }

  /**
   * Calls `listener` when a download has its file on disk, and again when
   * Roo gives that file another name.
   */
  onFile(listener: (record: DownloadRecord) => void): void {
    this.fileListeners.add(listener)
  }

  /**
   * Keeps the file of a download under a name that cannot be opened, from now
   * or from when it arrives, until putBack() or discard().
   */
  async setAside(guid: string): Promise<void> {
    const record = this.records.get(guid)
    if (!record) return
    record.aside = true
    if (record.state !== 'completed') return
    record.moving = this.hide(record)
    await record.moving
    this.emitFile(record)
  }

  private async hide(record: DownloadRecord): Promise<void> {
    const { filePath } = record
    if (!filePath || record.asideFrom) return
    if (!isSameFile(filePath, record.file)) return
    try {
      record.filePath = await setFileAside(filePath)
      record.asideFrom = filePath
    } catch {
      // It keeps its name; the question is asked all the same.
    }
  }

  /** Undoes setAside(). A name taken meanwhile is not replaced. */
  async putBack(guid: string): Promise<void> {
    const record = this.records.get(guid)
    if (!record) return
    record.aside = false
    await record.moving
    const { filePath, asideFrom } = record
    if (!filePath || !asideFrom || !isSameFile(filePath, record.file)) return
    record.asideFrom = undefined
    try {
      record.filePath = await moveFile(filePath, asideFrom)
      record.file = identityOf(record.filePath)
    } catch {
      // It stays under the other name; its record says which.
    }
    this.emitFile(record)
  }

  /** Brings back a download of an earlier process that was set aside. */
  restore(
    download: Pick<
      DownloadRecord,
      'guid' | 'url' | 'suggestedFilename' | 'filePath' | 'file' | 'asideFrom'
    >,
  ): DownloadRecord {
    const now = Date.now()
    const record: DownloadRecord = {
      ...download,
      state: 'completed',
      receivedBytes: download.file?.size ?? 0,
      totalBytes: download.file?.size ?? 0,
      startedAt: now,
      progressAt: now,
      finishedAt: now,
      reported: true,
      aside: true,
      restored: true,
      // The page it came from is not known any more.
      fromWebsite: isWebPage(download.url),
      seq: 0,
      claimedBy: new Set(),
    }
    this.records.set(record.guid, record)
    return record
  }

  /**
   * Leaves nothing of a download behind: cancels it, or deletes its file if
   * it finished first. Only the very file it wrote is deleted: `kept` means
   * that another one is at its path now, or that it could not be removed, and
   * `gone` that somebody has moved or deleted it.
   */
  async discard(guid: string): Promise<'removed' | 'kept' | 'gone'> {
    const record = this.records.get(guid)
    if (!record) return 'kept'
    record.mayKeep = false
    if (record.state === 'inProgress') {
      await this.cancel(guid).catch(() => {})
      record.held = false
      await this.waitForFinish(guid, undefined, DISCARD_WAIT_MS)
    }
    await record.moving
    record.aside = false
    if (record.state === 'completed' && record.filePath) {
      if (!existsSync(record.filePath)) return 'gone'
      if (!isSameFile(record.filePath, record.file)) return 'kept'
      try {
        await rm(record.filePath)
      } catch {
        return 'kept'
      }
      record.state = 'canceled'
      record.canceledByRoo = true
      record.filePath = undefined
    }
    return record.state === 'canceled' ? 'removed' : 'kept'
  }

  /**
   * Lets a download that may be kept past the browser's own warning. The
   * browser holds some files (by type, or fetched over an insecure
   * connection) until someone presses Keep in its download list, and
   * `Browser.keepDownload` does the same. Browsers without it leave the
   * record `held`, so waits return at once and say so. True when the browser
   * was holding the download and let it go.
   */
  async release(guid: string): Promise<boolean> {
    const record = this.records.get(guid)
    if (!record) return false
    record.mayKeep = true
    // The browser may not have decided before the first progress event.
    await this.waitForFolder(guid)
    this.watchHeld(record)
    return await this.keep(record)
  }

  private async keep(record: DownloadRecord): Promise<boolean> {
    if (!record.mayKeep || record.state !== 'inProgress') return false
    try {
      const { kept } = await this.browser.keepDownload({ guid: record.guid })
      return kept
    } catch {
      // An older browser: "'Browser.keepDownload' wasn't found".
      return false
    }
  }

  /** Nothing reports a hold; it shows as silence once all bytes are in. */
  private watchHeld(record: DownloadRecord): void {
    this.forgetHeldTimer(record.guid)
    if (record.state !== 'inProgress' || !record.totalBytes) return
    if (record.receivedBytes < record.totalBytes) return
    const timer = setTimeout(async () => {
      this.heldTimers.delete(record.guid)
      if (!record.mayKeep) {
        for (const listener of this.heldListeners) listener(record)
        return
      }
      // It may only have been held after release() asked.
      if ((await this.keep(record)) || record.state !== 'inProgress') return
      record.held = true
      this.emit(record)
    }, downloadTiming.heldAfterMs)
    this.heldTimers.set(record.guid, timer)
  }

  private forgetHeldTimer(guid: string): void {
    clearTimeout(this.heldTimers.get(guid))
    this.heldTimers.delete(guid)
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
      .filter(
        (record) =>
          !record.restored && !record.hiddenRead && (!accept || accept(record)),
      )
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
    const open = this.list(accept)
      .filter(
        (record) => !record.claimedBy.has(claimerId) && !record.trackingLost,
      )
      .sort((a, b) => a.seq - b.seq)
    return open.find((record) => stalledForMs(record) === undefined) ?? open[0]
  }

  /** Marks a finished download as collected; in-progress ones stay open. */
  claim(guid: string, claimerId = '', includeInProgress = false): void {
    const record = this.records.get(guid)
    if (record && (includeInProgress || record.state !== 'inProgress')) {
      record.claimedBy.add(claimerId)
    }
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
        if (
          !record.hiddenRead &&
          record.seq >= cursor &&
          (!accept || accept(record))
        ) {
          done(record)
        }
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

  /** waitForStart for the download the running withCapture is for. */
  async waitForCaptured(
    cursor: number,
    checkInMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<DownloadRecord | null> {
    const until =
      checkInMs === undefined ? undefined : performance.now() + checkInMs
    let next = cursor
    while (true) {
      const record = await this.waitForStart(
        next,
        until === undefined
          ? undefined
          : Math.max(0, until - performance.now()),
        signal,
      )
      if (!record || (await record.captured)) return record
      next = record.seq + 1
    }
  }

  /**
   * Resolves once Chromium has fixed where the download is saved: its first
   * progress event (the folder is chosen by the time the download is
   * announced; the event confirms it), the end of the download, or a stall
   * (no event for downloadTiming.stallCheckInMs, or `maxMs` when shorter).
   * `download` holds the browser-wide download folder only until then, not
   * for the whole transfer.
   */
  waitForFolder(
    guid: string,
    signal?: AbortSignal,
    maxMs?: number,
  ): Promise<void> {
    const current = this.records.get(guid)
    if (!current || current.reported || current.state !== 'inProgress') {
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const done = (error?: unknown) => {
        clearTimeout(timer)
        this.listeners.delete(onRecord)
        signal?.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve()
      }
      const onRecord = (record: DownloadRecord) => {
        if (record.guid === guid) done()
      }
      const onAbort = () => done(abortReason(signal))
      const timer = setTimeout(
        () => done(),
        Math.min(
          downloadTiming.stallCheckInMs,
          maxMs ?? Number.POSITIVE_INFINITY,
        ),
      )
      this.listeners.add(onRecord)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Resolves when the download completes or is canceled. There is no time
   * limit while data arrives: a large download may take as long as it takes,
   * and the user stops the wait by stopping the agent (the abort signal). It
   * resolves with the record still `inProgress` when no data has arrived for
   * downloadTiming.stallCheckInMs (see stalledForMs), or at `checkInMs` (the
   * MCP client's call budget); the download carries on and a later wait picks
   * it up.
   */
  waitForFinish(
    guid: string,
    signal?: AbortSignal,
    checkInMs?: number,
  ): Promise<DownloadRecord> {
    const current = this.records.get(guid)
    if (
      current &&
      (current.state !== 'inProgress' || current.held || current.trackingLost)
    ) {
      return Promise.resolve(current)
    }
    // Waiting again on a download that is already stalled waits for new data:
    // its silence is counted from now, not from the data that never came.
    const startedStalled =
      current !== undefined && stalledForMs(current) !== undefined
    const waitedFrom = Date.now()
    return new Promise((resolve, reject) => {
      let stallTimer: ReturnType<typeof setTimeout> | undefined
      const done = (value: DownloadRecord | null, error?: unknown) => {
        if (timer !== undefined) clearTimeout(timer)
        clearTimeout(stallTimer)
        this.listeners.delete(onRecord)
        signal?.removeEventListener('abort', onAbort)
        if (value) resolve(value)
        else reject(error)
      }
      const watchStall = () => {
        clearTimeout(stallTimer)
        const record = this.records.get(guid)
        if (!record) return
        const idle =
          Date.now() -
          Math.max(record.progressAt, startedStalled ? waitedFrom : 0)
        stallTimer = setTimeout(
          () => {
            const latest = this.records.get(guid)
            if (latest && stalledForMs(latest) !== undefined) done(latest)
            else watchStall()
          },
          Math.max(0, downloadTiming.stallCheckInMs - idle),
        )
      }
      const onRecord = (record: DownloadRecord) => {
        if (record.guid !== guid) return
        if (record.state !== 'inProgress' || record.held || record.trackingLost)
          done(record)
        else watchStall()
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
      watchStall()
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private emit(record: DownloadRecord): void {
    for (const listener of [...this.listeners]) listener(record)
  }

  private emitFile(record: DownloadRecord): void {
    for (const listener of this.fileListeners) listener(record)
  }

  private trim(): void {
    if (this.records.size <= MAX_RECORDS) return
    const oldest = [...this.records.values()].sort((a, b) => a.seq - b.seq)
    for (const record of oldest) {
      if (this.records.size <= MAX_RECORDS) break
      if (
        (record.state === 'inProgress' && !record.trackingLost) ||
        record.aside
      )
        continue
      this.records.delete(record.guid)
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
  if (!protocol?.Browser || typeof protocol.Browser.on !== 'function') {
    return undefined
  }
  const existing = trackers.get(protocol)
  if (existing) return existing
  const tracker = new DownloadTracker(
    protocol.Browser,
    () =>
      typeof session.connectionEpoch === 'function'
        ? session.connectionEpoch()
        : 0,
    (frameId) => frameOriginTab(session, frameId)?.tabId,
    (frameId) => frameOriginTab(session, frameId)?.url,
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
): PageInfo | undefined {
  const pages = session.pages as Partial<BrowserSession['pages']> | undefined
  const direct = pages?.getInfoByTarget?.(frameId)
  if (direct) return direct
  const popup = pageUiOf(session)
    ?.recentPopups()
    .find((record) => record.targetId === frameId)
  if (popup?.openerPageId === undefined) return undefined
  return pages?.getInfo?.(popup.openerPageId)
}

/** How far to follow tabs back to the ones that opened them. */
const MAX_TABS_BEHIND = 5

/**
 * The tab `record` came from, then the tab that opened that one, and so on:
 * a link often opens a page of its own that starts the download.
 */
export async function tabsBehind(
  session: BrowserSession,
  tracker: DownloadTracker,
  record: DownloadRecord,
): Promise<number[]> {
  const page = record.frameId
    ? await session.pageOfFrame?.(record.frameId).catch(() => undefined)
    : undefined
  const origin = tracker.originTab(record) ?? page?.tabId
  record.originTabId = origin
  const tabs = origin === undefined ? [] : [origin]
  const popups = pageUiOf(session)?.recentPopups() ?? []
  let targetId = page?.targetId ?? record.frameId
  while (targetId && tabs.length < MAX_TABS_BEHIND) {
    const popup = popups.find((entry) => entry.targetId === targetId)
    const opener =
      popup?.openerPageId === undefined
        ? undefined
        : session.pages.getInfo(popup.openerPageId)
    if (!opener) break
    tabs.push(opener.tabId)
    targetId = opener.targetId
  }
  return tabs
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

/** The state shown to the agent: `canceled` only when Roo canceled it. */
export function downloadState(
  record: DownloadRecord,
): DownloadRecord['state'] | 'failed' | 'unknown' {
  if (record.trackingLost) return 'unknown'
  return record.state === 'canceled' && !record.canceledByRoo
    ? 'failed'
    : record.state
}

export function formatDownload(record: DownloadRecord, claimerId = ''): string {
  const size = record.totalBytes
    ? `${formatBytes(record.receivedBytes)} of ${formatBytes(record.totalBytes)}`
    : formatBytes(record.receivedBytes)
  const where = record.filePath ? ` -> ${record.filePath}` : ''
  const lost = record.trackingLost
    ? ' [no longer tracked after the browser connection dropped]'
    : ''
  const renamed = record.renameFailed
    ? " [could not be renamed from the browser's temporary name]"
    : ''
  return `${record.guid}: ${JSON.stringify(record.suggestedFilename)} ${downloadState(record)} (${size})${where}${lost}${renamed}${record.claimedBy.has(claimerId) ? ' [collected]' : ''}`
}

/**
 * What to tell the agent about a download a wait handed back in progress:
 * empty while data arrives, else that it has stalled and what to check.
 */
export function stallNote(record: DownloadRecord): string {
  const idle = stalledForMs(record)
  if (idle === undefined) return ''
  if (record.held) {
    return " The browser is holding this file behind its own warning. To save it without that, cancel it and click the same element with `download`. If there is nothing to click, tell the user to press Keep in the browser's download list."
  }
  return ` No data has arrived for ${Math.round(idle / 1000)} s: the site may have stopped sending, or the browser may be holding it for a prompt (a dangerous-file warning, a save dialog). Check the page or \`downloads\` list; wait again if it should resume, or cancel it.`
}
