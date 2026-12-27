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
 * The error a reply that stalls midway ends with. Its wording says "timed out"
 * so the turn chain treats it as transient and resumes the reply.
 */
export class ModelStreamStallError extends Error {
  constructor(stallMs: number) {
    super(
      `The model request timed out: the provider sent nothing for ${spanOf(stallMs)}.`,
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
 */
export function modelStreamWatchdog(
  options: WatchdogOptions = {},
): LanguageModelV4Middleware {
  const stallMs = options.stallMs ?? MODEL_STREAM_STALL_MS
  const retries = options.retries ?? MODEL_STREAM_SILENT_RETRIES
  return {
    specificationVersion: 'v4',
    wrapStream: ({ params, model }) =>
      watchStream(model, params, stallMs, retries),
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
): Promise<LanguageModelV4StreamResult> {
  const outer = params.abortSignal
  let retried = 0

  // Opens one request; undefined when it stalled before the response came.
  const open = async (): Promise<Attempt | undefined> => {
    const stop = new AbortController()
    const abortSignal = outer
      ? AbortSignal.any([outer, stop.signal])
      : stop.signal
    const pending = Promise.resolve(model.doStream({ ...params, abortSignal }))
    const result = await within(pending, stallMs)
    if (result === STALLED) {
      stop.abort(new ModelStreamStallError(stallMs))
      pending.then(
        (late) => late.stream.cancel().catch(() => undefined),
        () => undefined,
      )
      return undefined
    }
    return { result, reader: result.stream.getReader(), stop }
  }

  // Opens a request, re-sending silent ones while retries remain.
  const openWithRetries = async (): Promise<Attempt> => {
    for (;;) {
      const attempt = await open()
      if (attempt) return attempt
      outer?.throwIfAborted()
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
  ): Promise<boolean> => {
    current.stop.abort(new ModelStreamStallError(stallMs))
    current.reader.cancel().catch(() => undefined)
    if (outer?.aborted) {
      controller.error(outer.reason)
      return false
    }
    if (produced || retried >= retries) {
      fail(
        controller,
        produced
          ? new ModelStreamStallError(stallMs)
          : new ModelStreamSilentError(stallMs, retried + 1),
      )
      return false
    }
    retried++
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
        let next: Awaited<ReturnType<Reader['read']>> | typeof STALLED
        try {
          next = await within(current.reader.read(), stallMs)
        } catch (error) {
          if (outer?.aborted) throw error
          // The connection broke. A stream that errors ends the reply without
          // a word; an error part reaches the turn chain and the user.
          fail(controller, error)
          return
        }
        if (next === STALLED) {
          if (await recover(controller)) continue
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

/** `work`, or STALLED if it has not settled within `ms`. */
function within<T>(work: Promise<T>, ms: number): Promise<T | typeof STALLED> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stalled = new Promise<typeof STALLED>((resolve) => {
    timer = setTimeout(() => resolve(STALLED), ms)
  })
  return Promise.race([work, stalled]).finally(() => clearTimeout(timer))
}
