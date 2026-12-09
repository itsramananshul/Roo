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
}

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
): Promise<LoadState> {
  const returnAfterMs =
    opts.returnAfterMs ??
    (opts.signal ? Number.POSITIVE_INFINITY : TIMEOUTS.PAGE_LOAD_WAIT)
  const returnAt = Date.now() + returnAfterMs
  let state = { readyState: 'unknown', url: '' }
  await delay(50, opts.signal)
  for (;;) {
    try {
      const result = await session.Runtime.evaluate({
        expression: '({readyState: document.readyState, url: location.href})',
        returnByValue: true,
      })
      const value = result.result?.value as typeof state | undefined
      if (value) state = value
      if (state.readyState === 'complete') return { complete: true, ...state }
    } catch (error) {
      // A torn-down execution context mid-navigation is expected; keep
      // polling. A closed tab or dropped connection will never load.
      if (isSessionGone(error)) throw error
    }
    if (Date.now() >= returnAt) return { complete: false, ...state }
    await delay(LOAD_POLL_MS, opts.signal)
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
    return waitForLoad(session, opts)
  }

  async reload(opts: LoadWaitOptions = {}): Promise<LoadState> {
    const { session } = await this.pages.getSession(this.pageId, {
      allowUnresponsive: true,
    })
    await session.Page.reload()
    return waitForLoad(session, opts)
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
    return waitForLoad(session, opts)
  }
}
