import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider'

/**
 * How long a model request may stay silent before Roo treats it as stalled.
 * Generous on purpose: a reasoning model or a local model working through a
 * long prompt can be quiet for minutes. Only time spent waiting on the model
 * counts. Tool calls run outside the model request, and a reader that is not
 * asking for data (backpressure) does not count either.
 */
export const MODEL_STREAM_STALL_MS = 10 * 60_000

/** Silent requests re-sent before any output, before the turn gets an error. */
export const MODEL_STREAM_SILENT_RETRIES = 2

/**
 * A clock that stood still for longer than this means the computer slept (or
 * the whole server did), and the provider has most likely hung up meanwhile.
 */
export const SLEEP_GAP_MS = 30_000

/** Replaced in tests, so that the computer sleeps when they say so. */
export interface WatchdogClock {
  now(): number
  checkEveryMs: number
}

const systemClock: WatchdogClock = { now: Date.now, checkEveryMs: 2_000 }

/**
 * The error a reply that stalls midway ends with. Its wording says "timed out"
 * so the turn chain treats it as transient and resumes the reply.
 */
export class ModelStreamStallError extends Error {
  constructor(silence: Silence, stallMs: number) {
    super(
      silence === SLEPT
        ? 'The model request timed out: the computer was asleep.'
        : `The model request timed out: the provider sent nothing for ${spanOf(stallMs)}.`,
    )
    this.name = 'ModelStreamStallError'
  }
}

/**
 * The error a reply whose provider stream ended without its finish part gets.
 * Its wording matches the OpenAI-compatible client's, and the turn chain treats
 * it as transient and resumes the reply.
 */
export class ModelStreamCutError extends Error {
  constructor() {
    super('The model response stream ended without a finish reason.')
    this.name = 'ModelStreamCutError'
  }
}

/**
 * The error when the re-sent requests stayed silent too. It is not worded as
 * transient: each request already had its full time, and the turn chain trying
 * them all again would keep the user waiting for hours.
 */
class ModelStreamSilentError extends Error {
  constructor(stallMs: number, requests: number) {
    super(
      `The model did not answer: it sent nothing for ${spanOf(stallMs)}, ${requests} times in a row.`,
    )
    this.name = 'ModelStreamSilentError'
  }
}

function spanOf(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return `${ms} ms`
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

interface WatchdogOptions {
  stallMs?: number
  retries?: number
  clock?: WatchdogClock
}

type StreamPart = LanguageModelV4StreamPart
type Reader = ReadableStreamDefaultReader<StreamPart>

/** Parts that carry no model output, so re-sending after them is safe. */
const PREAMBLE = new Set<StreamPart['type']>([
  'stream-start',
  'response-metadata',
  'raw',
])

/**
 * Recovers a model request that goes silent. Before any output the request is
 * sent again (up to `retries` times) and then ends with a
 * ModelStreamSilentError. After output the stream ends with a
 * ModelStreamStallError, which the turn chain resumes. Stop (the caller's abort
 * signal) is never delayed.
 *
 * After the computer slept a silent request is given up at once instead, and
 * that does not count as one of its retries.
 */
export function modelStreamWatchdog(
  options: WatchdogOptions = {},
): LanguageModelV4Middleware {
  const stallMs = options.stallMs ?? MODEL_STREAM_STALL_MS
  const retries = options.retries ?? MODEL_STREAM_SILENT_RETRIES
  const clock = options.clock ?? systemClock
  return {
    specificationVersion: 'v4',
    wrapStream: ({ params, model }) =>
      watchStream(model, params, stallMs, retries, clock),
  }
}

interface Attempt {
  result: LanguageModelV4StreamResult
  reader: Reader
  stop: AbortController
}

async function watchStream(
  model: LanguageModelV4,
  params: LanguageModelV4CallOptions,
  stallMs: number,
  retries: number,
  clock: WatchdogClock,
): Promise<LanguageModelV4StreamResult> {
  const outer = params.abortSignal
  let retried = 0

  // Opens one request, or says why no response came.
  const open = async (): Promise<Attempt | Silence> => {
    const stop = new AbortController()
    const abortSignal = outer
      ? AbortSignal.any([outer, stop.signal])
      : stop.signal
    const pending = Promise.resolve(model.doStream({ ...params, abortSignal }))
    const result = await within(pending, stallMs, clock)
    if (isSilence(result)) {
      stop.abort(new ModelStreamStallError(result, stallMs))
      pending.then(
        (late) => late.stream.cancel().catch(() => undefined),
        () => undefined,
      )
      return result
    }
    return { result, reader: result.stream.getReader(), stop }
  }

  // Opens a request, re-sending silent ones while retries remain.
  const openWithRetries = async (): Promise<Attempt> => {
    for (;;) {
      const attempt = await open()
      if (!isSilence(attempt)) return attempt
      outer?.throwIfAborted()
      if (attempt === SLEPT) continue
      if (retried >= retries) {
        throw new ModelStreamSilentError(stallMs, retried + 1)
      }
      retried++
    }
  }

  let current = await openWithRetries()
  let produced = false
  let startSent = false
  let finished = false
  let errored = false

  // After a stall: true when a re-sent request now replaces the silent one,
  // false when the stream has been ended instead.
  const recover = async (
    controller: ReadableStreamDefaultController<StreamPart>,
    silence: Silence,
  ): Promise<boolean> => {
    current.stop.abort(new ModelStreamStallError(silence, stallMs))
    current.reader.cancel().catch(() => undefined)
    if (outer?.aborted) {
      controller.error(outer.reason)
      return false
    }
    if (produced) {
      fail(controller, new ModelStreamStallError(silence, stallMs))
      return false
    }
    if (silence === STALLED) {
      if (retried >= retries) {
        fail(controller, new ModelStreamSilentError(stallMs, retried + 1))
        return false
      }
      retried++
    }
    try {
      current = await openWithRetries()
      finished = false
      errored = false
      return true
    } catch (error) {
      fail(controller, error)
      return false
    }
  }

  const stream = new ReadableStream<StreamPart>({
    async pull(controller) {
      for (;;) {
        let next: Awaited<ReturnType<Reader['read']>> | Silence
        try {
          next = await within(current.reader.read(), stallMs, clock)
        } catch (error) {
          if (outer?.aborted) throw error
          // The connection broke. A stream that errors ends the reply without
          // a word; an error part reaches the turn chain and the user.
          fail(controller, error)
          return
        }
        if (isSilence(next)) {
          if (await recover(controller, next)) continue
          return
        }
        if (next.done) {
          // A stream that closes without its finish part was cut off (a proxy
          // or gateway can end the response cleanly). Say so instead of
          // treating the partial output as a finished reply.
          if (!finished && !errored && !outer?.aborted) {
            fail(controller, new ModelStreamCutError())
          } else {
            controller.close()
          }
          return
        }
        const part = next.value
        if (part.type === 'finish') finished = isRealFinish(part)
        if (part.type === 'error') errored = true
        if (part.type === 'stream-start') {
          // A re-sent request starts again; the consumer saw one start.
          if (startSent) continue
          startSent = true
        } else if (!PREAMBLE.has(part.type)) {
          produced = true
        }
        controller.enqueue(part)
        return
      }
    },
    async cancel(reason) {
      await current.reader.cancel(reason).catch(() => undefined)
    },
  })
  return { ...current.result, stream }
}

/**
 * Whether a finish part came from the provider's own closing event. OpenAI
 * Responses and Google synthesize one with no raw reason and "other" when the
 * stream ends early.
 */
function isRealFinish(part: Extract<StreamPart, { type: 'finish' }>): boolean {
  const reason = part.finishReason
  return !(reason?.unified === 'other' && reason?.raw == null)
}

/**
 * Ends the stream the way a provider reports a mid-stream failure: an error
 * part, which the tool loop turns into the turn's error chunk.
 */
function fail(
  controller: ReadableStreamDefaultController<StreamPart>,
  error: unknown,
): void {
  controller.enqueue({ type: 'error', error })
  controller.close()
}

const STALLED = Symbol('stalled')
const SLEPT = Symbol('slept')
type Silence = typeof STALLED | typeof SLEPT

function isSilence(value: unknown): value is Silence {
  return value === STALLED || value === SLEPT
}

/**
 * `work`, or STALLED if it has not settled within `ms`, or SLEPT if the
 * computer slept meanwhile. A connection that survived the sleep has until the
 * next check to deliver.
 */
function within<T>(
  work: Promise<T>,
  ms: number,
  { now, checkEveryMs }: WatchdogClock,
): Promise<T | Silence> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let checks: ReturnType<typeof setInterval> | undefined
  const silent = new Promise<Silence>((resolve) => {
    let last = now()
    let slept = false
    const check = () => {
      const time = now()
      if (slept) resolve(SLEPT)
      else slept = time - last > checkEveryMs + SLEEP_GAP_MS
      last = time
    }
    checks = setInterval(check, checkEveryMs)
    timer = setTimeout(() => {
      check()
      // A timer that ran on during the sleep says nothing about the provider.
      if (!slept) resolve(STALLED)
    }, ms)
  })
  return Promise.race([work, silent]).finally(() => {
    clearTimeout(timer)
    clearInterval(checks)
  })
}
