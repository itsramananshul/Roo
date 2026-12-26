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
 * A parked call is dropped (and its work stopped) after `idleMs` with no
 * repeat and, oldest first, past `max` parked calls per browser. A call that
 * only reads is also dropped when its page starts navigating or goes away,
 * and not handed out once another call may have changed the page, so a result
 * from before the change never answers a later look.
 *
 * A call that acts (a click) is what may have made the page navigate, so its
 * work is stopped then, but it is remembered: starting it over would do it a
 * second time. The repeat fails with an AbortError instead.
 *
 * The user's Stop ends every parked call of the run.
 */
export const parkedWork = { idleMs: 120_000, max: 8 }

export interface StartedWork<T> {
  running: Promise<T>
  abort: (reason: Error) => void
}

interface Slot {
  work: StartedWork<unknown>
  extra: unknown
  version: number
  timer: ReturnType<typeof setTimeout>
  unwatch: () => void
}

/** A parked call: its work, and what is needed to answer the repeat. */
export interface ParkedCall<T, E> {
  work: StartedWork<T>
  extra: E
  /** ParkedWorkStore.version of the page when the work started. */
  version: number
}

interface PageChangeSource {
  onPageChange?: (pageId: number, listener: () => void) => () => void
}

function dropped(reason: string): Error {
  const error = new Error(reason)
  error.name = 'AbortError'
  return error
}

export class ParkedWorkStore {
  private readonly slots = new Map<string, Slot>()
  private readonly changes = new Map<number, number>()
  private changesAnywhere = 0

  constructor(private readonly pageUi: PageChangeSource | undefined) {}

  get size(): number {
    return this.slots.size
  }

  /** Goes up whenever a call may have changed `pageId`. */
  version(pageId: number): number {
    return this.changesAnywhere + (this.changes.get(pageId) ?? 0)
  }

  /** A call may have changed `pageId`, or any page when it names none. */
  noteChange(pageId: number | undefined): void {
    if (pageId === undefined) this.changesAnywhere++
    else this.changes.set(pageId, (this.changes.get(pageId) ?? 0) + 1)
  }

  put<T, E>(
    key: string,
    pageId: number,
    { work, extra, version }: ParkedCall<T, E>,
    acts: boolean,
    stop?: AbortSignal,
  ) {
    if (stop?.aborted) {
      work.running.catch(() => {})
      work.abort(dropped('The run was stopped.'))
      return
    }
    this.drop(key, 'A newer call replaced the parked one.')
    while (this.slots.size >= parkedWork.max) {
      const oldest = this.slots.keys().next().value
      if (oldest === undefined) break
      this.drop(oldest, 'Too many parked calls; the oldest was stopped.')
    }
    let leave: (reason: Error) => void = () => {}
    const running = acts
      ? Promise.race([
          work.running,
          new Promise<never>((_, reject) => {
            leave = reject
          }),
        ])
      : work.running
    running.catch(() => {})
    const onPageChange = () => {
      const reason = 'The page navigated or closed.'
      if (!acts) return this.drop(key, reason)
      work.abort(dropped(reason))
      leave(dropped(reason))
    }
    const timer = setTimeout(
      () => this.drop(key, 'Nobody came back for the parked call.'),
      parkedWork.idleMs,
    )
    ;(timer as { unref?: () => void }).unref?.()
    const unwatchPage = this.pageUi?.onPageChange?.(pageId, onPageChange)
    const onStop = () => this.drop(key, 'The run was stopped.')
    stop?.addEventListener('abort', onStop, { once: true })
    const unwatch = () => {
      unwatchPage?.()
      stop?.removeEventListener('abort', onStop)
    }
    this.slots.set(key, {
      work: { running, abort: work.abort },
      extra,
      version,
      timer,
      unwatch,
    })
  }

  /** Removes and returns the parked call for `key`, if any. */
  take<T, E>(key: string): ParkedCall<T, E> | undefined {
    const slot = this.slots.get(key)
    if (!slot) return undefined
    this.slots.delete(key)
    clearTimeout(slot.timer)
    slot.unwatch()
    return {
      work: slot.work as StartedWork<T>,
      extra: slot.extra as E,
      version: slot.version,
    }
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
