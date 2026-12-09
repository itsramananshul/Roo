/**
 * A first-come, first-served lane for work that touches something only one
 * agent can use at a time.
 *
 * Roo runs many conversations against one browser and one Mac at once. Most
 * state is per tab and needs no coordination, but a few resources are
 * single-user by nature: the system clipboard, the frontmost macOS app and
 * keyboard focus, and the browser-wide download folder. Work on those runs
 * through a lane: callers queue in arrival order, each holds the lane only for
 * one short operation, and a caller that would wait longer than its limit gets
 * an `ExclusiveLaneBusyError` it can turn into a clear "try again" result
 * instead of hanging or interleaving with another task.
 */

export class ExclusiveLaneBusyError extends Error {
  constructor(
    readonly lane: string,
    readonly waitedMs: number,
  ) {
    super(
      `${lane} is in use by another task (waited ${Math.round(waitedMs / 1000)} s).`,
    )
    this.name = 'ExclusiveLaneBusyError'
  }
}

export interface ExclusiveLaneRunOptions {
  /** Stops waiting (and rejects) when aborted; a holder is never cut short. */
  signal?: AbortSignal
  /** Longest wait for the lane before giving up; defaults to the lane's own. */
  maxWaitMs?: number
}

interface Waiter {
  grant: () => void
  settled: boolean
}

export class ExclusiveLane {
  private held = false
  private readonly waiters: Waiter[] = []

  constructor(
    /** Shown in the busy error, e.g. "The clipboard". */
    readonly name: string,
    private readonly defaultMaxWaitMs: number = 30_000,
  ) {}

  /** True while some caller holds the lane. */
  get busy(): boolean {
    return this.held
  }

  /** Callers queued behind the current holder. */
  get waiting(): number {
    return this.waiters.filter((waiter) => !waiter.settled).length
  }

  /** Runs `work` alone in the lane, after everyone who queued before. */
  async run<T>(
    work: () => Promise<T>,
    options: ExclusiveLaneRunOptions = {},
  ): Promise<T> {
    await this.acquire(options)
    try {
      return await work()
    } finally {
      this.release()
    }
  }

  private acquire(options: ExclusiveLaneRunOptions): Promise<void> {
    const { signal } = options
    if (signal?.aborted) return Promise.reject(abortError(signal))
    if (!this.held) {
      this.held = true
      return Promise.resolve()
    }
    const maxWaitMs = options.maxWaitMs ?? this.defaultMaxWaitMs
    const startedAt = Date.now()
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        settled: false,
        grant: () => {
          finish()
          resolve()
        },
      }
      const finish = () => {
        waiter.settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const giveUp = (error: Error) => {
        if (waiter.settled) return
        finish()
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(error)
      }
      const onAbort = () => giveUp(abortError(signal))
      const timer = setTimeout(
        () =>
          giveUp(new ExclusiveLaneBusyError(this.name, Date.now() - startedAt)),
        Math.max(0, maxWaitMs),
      )
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  private release(): void {
    // Hand the lane straight to the next live waiter so nobody can cut in
    // between; only an empty queue frees it.
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (next && !next.settled) {
        next.grant()
        return
      }
    }
    this.held = false
  }
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}
