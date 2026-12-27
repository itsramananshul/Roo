import type { NavigateResult } from '@roo/cdp-protocol/domains/page'
import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { PageManager } from './pages'

const LOAD_POLL_MS = 150

/** Where a page's load stood when a navigation call returned. */
export interface LoadState {
  /** True once document.readyState reached "complete". */
  complete: boolean
  /** Last document.readyState read ("loading", "interactive", "complete"), or "unknown". */
  readyState: string
  url: string
  /**
   * True when a JavaScript dialog froze the page before it finished loading;
   * the load resumes once the dialog is answered (see PageUiTracker).
   */
  dialog?: boolean
  /**
   * True when the server had not answered the navigation yet. Until it does
   * the browser holds every read of the page, so callers should not try one.
   */
  awaitingResponse?: boolean
  /** back/forward had no page to go to; nothing was navigated. */
  noHistory?: boolean
  /** The browser's error when the address could not be loaded, e.g. net::ERR_NAME_NOT_RESOLVED. */
  failed?: string
  /** The address is a file: it downloads and the page stays where it was. */
  download?: boolean
}

/** Calls `listener` when a JavaScript dialog is (or becomes) open on the page; returns an unsubscribe. */
export type DialogWatch = (listener: () => void) => () => void

/**
 * How long a navigation call waits for its load. With `returnAfterMs` it
 * returns control at that point with `complete: false` while the browser
 * keeps loading; with only a `signal` it waits until the page is complete or
 * the signal aborts (the user's Stop). With neither, it returns control after
 * TIMEOUTS.PAGE_LOAD_WAIT, so a caller that cannot be stopped never leaves a
 * poll running forever. Navigation never stops or fails a slow load.
 */
export interface LoadWaitOptions {
  signal?: AbortSignal
  returnAfterMs?: number
}

const delay = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

/** Polls readyState until the document is complete, Stop, or the return-control point. */
export async function waitForLoad(
  session: ProtocolApi,
  opts: LoadWaitOptions = {},
  watchDialog?: DialogWatch,
): Promise<LoadState> {
  const returnAfterMs =
    opts.returnAfterMs ??
    (opts.signal ? Number.POSITIVE_INFINITY : TIMEOUTS.PAGE_LOAD_WAIT)
  const returnAt = Date.now() + returnAfterMs
  let state = { readyState: 'unknown', url: '' }
  // A dialog (an alert in an onload handler, a beforeunload prompt) freezes
  // the renderer, so readyState reads would hang until the CDP request
  // timeout; stop polling and report it instead.
  let dialogOpen = false
  let onDialog = () => {}
  const dialogOpened = new Promise<'dialog'>((resolve) => {
    onDialog = () => {
      dialogOpen = true
      resolve('dialog')
    }
  })
  // Subscribe after the first pause: by then Page.javascriptDialogClosed for
  // a dialog this navigation discarded has arrived, and a dialog the new page
  // opened meanwhile is still caught (watchDialog reports a pending one).
  await delay(50, opts.signal)
  const unwatch = watchDialog?.(onDialog) ?? (() => {})
  try {
    for (;;) {
      if (dialogOpen) return { complete: false, ...state, dialog: true }
      const read = await readBefore(
        readLoadState(session, dialogOpened),
        returnAt,
        opts.signal,
      )
      if (read === 'return') return { complete: false, ...state }
      if (read === 'dialog') return { complete: false, ...state, dialog: true }
      if (read) state = read
      if (state.readyState === 'complete') return { complete: true, ...state }
      if (Date.now() >= returnAt) return { complete: false, ...state }
      await delay(LOAD_POLL_MS, opts.signal)
    }
  } finally {
    unwatch()
  }
}

async function readLoadState(
  session: ProtocolApi,
  dialogOpened: Promise<'dialog'>,
): Promise<{ readyState: string; url: string } | 'dialog' | undefined> {
  const reading = session.Runtime.evaluate({
    expression: '({readyState: document.readyState, url: location.href})',
    returnByValue: true,
  })
  try {
    const result = await Promise.race([reading, dialogOpened])
    if (result === 'dialog') return 'dialog'
    return result.result?.value as { readyState: string; url: string }
  } catch (error) {
    // A torn-down execution context mid-navigation is expected; keep
    // polling. A closed tab or dropped connection will never load.
    if (isSessionGone(error)) throw error
    return undefined
  } finally {
    reading.catch(() => {})
  }
}

/**
 * Races a load-state read against the return point and Stop, so a renderer
 * that is stuck in a script does not make the read wait out the CDP request
 * timeout past the time the caller asked to get control back.
 */
function readBefore(
  reading: Promise<{ readyState: string; url: string } | 'dialog' | undefined>,
  returnAt: number,
  signal?: AbortSignal,
): Promise<
  { readyState: string; url: string } | 'dialog' | undefined | 'return'
> {
  const wait = returnAt - Date.now()
  if (wait <= 0) {
    reading.catch(() => {})
    return Promise.resolve('return')
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      cleanup()
      reject(abortError(signal))
    }
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (Number.isFinite(wait)) {
      timer = setTimeout(() => {
        cleanup()
        resolve('return')
      }, wait)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    else
      reading.then(
        (value) => {
          cleanup()
          resolve(value)
        },
        (error) => {
          cleanup()
          reject(error)
        },
      )
  })
}

function isSessionGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /session with given id not found|no target with given id|target closed|page crashed|cdp not connected/i.test(
    message,
  )
}

/**
 * Waits for the browser to answer a navigation command. Page.navigate only
 * answers once the server sends a response, and not at all while a
 * leave-page (beforeunload) dialog is up, so this returns at a dialog or at
 * the return-control point instead (the navigation itself carries on).
 */
async function untilNavigationAnswered(
  request: Promise<unknown>,
  url: string,
  opts: LoadWaitOptions,
  watchDialog: DialogWatch | undefined,
): Promise<LoadState | undefined> {
  const returnAfterMs =
    opts.returnAfterMs ??
    (opts.signal ? Number.POSITIVE_INFINITY : TIMEOUTS.PAGE_LOAD_WAIT)
  let timer: ReturnType<typeof setTimeout> | undefined
  let unwatch = () => {}
  let onAbort = () => {}
  try {
    return await Promise.race([
      request.then(() => undefined),
      new Promise<LoadState>((resolve) => {
        // A dialog already open when the command went out is discarded by
        // the navigation itself; only one opening now (beforeunload) blocks.
        let subscribing = true
        unwatch =
          watchDialog?.(() => {
            if (!subscribing)
              resolve({
                complete: false,
                readyState: 'unknown',
                url,
                dialog: true,
              })
          }) ?? unwatch
        subscribing = false
      }),
      new Promise<LoadState>((resolve, reject) => {
        if (Number.isFinite(returnAfterMs)) {
          timer = setTimeout(
            () =>
              resolve({
                complete: false,
                readyState: 'waiting for the server to respond',
                url,
                awaitingResponse: true,
              }),
            Math.max(0, returnAfterMs),
          )
        }
        onAbort = () => reject(abortError(opts.signal))
        if (opts.signal?.aborted) onAbort()
        else opts.signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    unwatch()
    opts.signal?.removeEventListener('abort', onAbort)
    request.catch(() => {})
  }
}

/** Navigation for a single page: url / reload / back / forward, each awaiting load. */
export class Navigation {
  constructor(
    private readonly pages: PageManager,
    private readonly pageId: number,
    private readonly watchDialog?: DialogWatch,
    private readonly pendingNavigation?: () => { url: string } | undefined,
  ) {}

  /**
   * Page.navigate and Page.reload are answered by the browser, so they work
   * (and discard the dialog) even on a page frozen by a JavaScript dialog the
   * agent attached too late to see.
   */
  async goto(url: string, opts: LoadWaitOptions = {}): Promise<LoadState> {
    const { session } = await this.pages.getSession(this.pageId, {
      allowUnresponsive: true,
    })
    return this.navigateAndWait(
      session,
      session.Page.navigate({ url }),
      url,
      opts,
    )
  }

  async reload(opts: LoadWaitOptions = {}): Promise<LoadState> {
    const { session } = await this.pages.getSession(this.pageId, {
      allowUnresponsive: true,
    })
    return this.navigateAndWait(
      session,
      session.Page.reload().then(() => undefined),
      '',
      opts,
    )
  }

  async back(opts: LoadWaitOptions = {}): Promise<LoadState> {
    return this.history(-1, opts)
  }

  async forward(opts: LoadWaitOptions = {}): Promise<LoadState> {
    return this.history(1, opts)
  }

  /**
   * Moves through the session history from the browser side. Running
   * history.back() in the page instead hung on a page frozen by a dialog
   * (renderer calls get no answer, and awaitPromise has no request timeout).
   */
  private async history(
    step: 1 | -1,
    opts: LoadWaitOptions,
  ): Promise<LoadState> {
    const { session } = await this.pages.getSession(this.pageId, {
      allowUnresponsive: true,
    })
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    const entry = entries[currentIndex + step]
    if (!entry) {
      const load = await waitForLoad(session, opts, this.watchDialog)
      return { ...load, noHistory: true }
    }
    return this.navigateAndWait(
      session,
      session.Page.navigateToHistoryEntry({ entryId: entry.id }).then(
        () => undefined,
      ),
      entry.url,
      opts,
    )
  }

  private async navigateAndWait(
    session: ProtocolApi,
    request: Promise<NavigateResult | undefined>,
    url: string,
    opts: LoadWaitOptions,
  ): Promise<LoadState> {
    const early = await untilNavigationAnswered(
      request,
      url,
      opts,
      this.watchDialog,
    )
    if (early) return early
    // Answered already, so this does not wait. Page.navigate reports a failed
    // load or a download here and nowhere else.
    const answer = await request
    const load = await waitForLoad(session, opts, this.watchDialog)
    if (answer?.isDownload) return { ...load, download: true }
    if (answer?.errorText) return { ...load, failed: answer.errorText }
    // Reload and history moves are answered before the server replies, so a
    // page still waiting on it looks like any other incomplete load.
    if (!load.complete && !load.dialog) {
      const pending = this.pendingNavigation?.()
      if (pending) {
        return {
          ...load,
          readyState: 'waiting for the server to respond',
          url: pending.url || load.url,
          awaitingResponse: true,
        }
      }
    }
    return load
  }
}
