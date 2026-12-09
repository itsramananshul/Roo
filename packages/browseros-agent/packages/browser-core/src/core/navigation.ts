import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'
import { TIMEOUTS } from '@browseros/shared/constants/timeouts'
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
      const read = await readLoadState(session, dialogOpened)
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

function isSessionGone(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /session with given id not found|no target with given id|target closed|cdp not connected/i.test(
    message,
  )
}

/** Navigation for a single page: url / reload / back / forward, each awaiting load. */
export class Navigation {
  constructor(
    private readonly pages: PageManager,
    private readonly pageId: number,
    private readonly watchDialog?: DialogWatch,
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
    await session.Page.navigate({ url })
    return waitForLoad(session, opts, this.watchDialog)
  }

  async reload(opts: LoadWaitOptions = {}): Promise<LoadState> {
    const { session } = await this.pages.getSession(this.pageId, {
      allowUnresponsive: true,
    })
    await session.Page.reload()
    return waitForLoad(session, opts, this.watchDialog)
  }

  async back(opts: LoadWaitOptions = {}): Promise<LoadState> {
    return this.history('back', opts)
  }

  async forward(opts: LoadWaitOptions = {}): Promise<LoadState> {
    return this.history('forward', opts)
  }

  private async history(
    direction: 'back' | 'forward',
    opts: LoadWaitOptions,
  ): Promise<LoadState> {
    const { session } = await this.pages.getSession(this.pageId)
    await session.Runtime.evaluate({
      expression: `history.${direction}()`,
      awaitPromise: true,
    })
    return waitForLoad(session, opts, this.watchDialog)
  }
}
