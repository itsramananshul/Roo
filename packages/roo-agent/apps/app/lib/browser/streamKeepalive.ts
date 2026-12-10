/**
 * Keeps a long-lived server-sent stream in an MV3 background worker alive and
 * honest. Chrome stops an extension service worker after about 30 s without
 * extension events or API calls, and bytes arriving on a fetch do not count:
 * the stream dies with the worker and only comes back when something else
 * wakes it. Every chunk (SSE comment pings included) therefore reports
 * activity, which the caller turns into a cheap extension API call, and a
 * stream that stops delivering anything is aborted so the caller reconnects.
 */

/** Passes chunks through unchanged, calling `onActivity` for each one. */
export function watchActivity<T>(
  onActivity: () => void,
): TransformStream<T, T> {
  return new TransformStream<T, T>({
    transform(chunk, controller) {
      onActivity()
      controller.enqueue(chunk)
    },
  })
}

export interface StallGuard {
  /** Records that the stream delivered something. */
  touch(): void
  /** Stops watching. */
  stop(): void
}

/**
 * Aborts `controller` once nothing arrived for `stallMs` (a half-open socket
 * or a hung server never ends the read on its own).
 */
export function stallGuard(
  controller: AbortController,
  stallMs: number,
  clock: {
    now(): number
    every(ms: number, run: () => void): () => void
  } = {
    now: () => Date.now(),
    every: (ms, run) => {
      const timer = setInterval(run, ms)
      return () => clearInterval(timer)
    },
  },
): StallGuard {
  let last = clock.now()
  const cancel = clock.every(
    Math.min(5_000, Math.max(10, Math.floor(stallMs / 4))),
    () => {
      if (clock.now() - last < stallMs) return
      cancel()
      controller.abort(new Error(`No data for ${stallMs} ms`))
    },
  )
  return {
    touch: () => {
      last = clock.now()
    },
    stop: () => cancel(),
  }
}
