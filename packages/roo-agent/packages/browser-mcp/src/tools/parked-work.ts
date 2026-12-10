import type { BrowserSession } from '@roo/browser-core/core/session'

/**
 * Work a page tool handed back while it was still running.
 *
 * When a page stops answering for a while (busy main thread, see
 * framework.ts pageHoldGuard), executeTool checks in with the agent instead
 * of waiting on. The work itself keeps going: a page whose accessibility tree
 * honestly takes 40 s to build is slow, not stuck. It is parked here, and
 * when the agent repeats the same call (same page, tool, caller and
 * arguments) the repeat attaches to it instead of starting the work over: it
 * gets the result if it has arrived, the error if the work failed, or waits
 * again with the same check-in.
 *
 * A parked call is dropped (and its work stopped) when its page starts
 * navigating or goes away, so a result read from the previous document is
 * never handed out; after `idleMs` with no repeat; and, oldest first, past
 * `max` parked calls per browser.
 */
export const parkedWork = { idleMs: 120_000, max: 8 }

export interface StartedWork<T> {
  running: Promise<T>
  abort: (reason: Error) => void
}

interface Slot {
  work: StartedWork<unknown>
  extra: unknown
  timer: ReturnType<typeof setTimeout>
  unwatch: () => void
}

interface PageChangeSource {
  onPageChange?: (pageId: number, listener: () => void) => () => void
}

function dropped(reason: string): Error {
  const error = new Error(reason)
  error.name = 'AbortError'
  return error
}

class ParkedWorkStore {
  private readonly slots = new Map<string, Slot>()

  constructor(private readonly pageUi: PageChangeSource | undefined) {}

  get size(): number {
    return this.slots.size
  }

  put<T>(key: string, pageId: number, work: StartedWork<T>, extra: unknown) {
    this.drop(key, 'A newer call replaced the parked one.')
    while (this.slots.size >= parkedWork.max) {
      const oldest = this.slots.keys().next().value
      if (oldest === undefined) break
      this.drop(oldest, 'Too many parked calls; the oldest was stopped.')
    }
    work.running.catch(() => {})
    const timer = setTimeout(
      () => this.drop(key, 'Nobody came back for the parked call.'),
      parkedWork.idleMs,
    )
    ;(timer as { unref?: () => void }).unref?.()
    const unwatch =
      this.pageUi?.onPageChange?.(pageId, () =>
        this.drop(key, 'The page navigated or closed.'),
      ) ?? (() => {})
    this.slots.set(key, {
      work: work as StartedWork<unknown>,
      extra,
      timer,
      unwatch,
    })
  }

  /** Removes and returns the parked call for `key`, if any. */
  take<T, E>(key: string): { work: StartedWork<T>; extra: E } | undefined {
    const slot = this.slots.get(key)
    if (!slot) return undefined
    this.slots.delete(key)
    clearTimeout(slot.timer)
    slot.unwatch()
    return { work: slot.work as StartedWork<T>, extra: slot.extra as E }
  }

  private drop(key: string, reason: string): void {
    this.take(key)?.work.abort(dropped(reason))
  }
}

const stores = new WeakMap<object, ParkedWorkStore>()

/** The parked calls of one browser (shared by every wrapper of its session). */
export function parkedWorkOf(session: BrowserSession): ParkedWorkStore {
  const pageUi = (session as { pageUi?: PageChangeSource & object }).pageUi
  const owner: object = pageUi ?? session
  let store = stores.get(owner)
  if (!store) {
    store = new ParkedWorkStore(pageUi)
    stores.set(owner, store)
  }
  return store
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

/** Identity of a call for parking: page, tool, caller and normalized args. */
export function parkKey(
  tool: string,
  pageId: number,
  callerId: string | undefined,
  args: Record<string, unknown>,
): string {
  return JSON.stringify([pageId, tool, callerId ?? '', stable(args)])
}
