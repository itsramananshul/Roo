/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type {
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider'

/**
 * Decides about a model request that failed before any output. Resolves to
 * true once it is time to send it again, to false when the error stands.
 */
export type RetryRequest = (
  error: unknown,
  signal: AbortSignal,
) => Promise<boolean>

/** Parts that carry no model output, so sending again after them is safe. */
const PREAMBLE = new Set<LanguageModelV4StreamPart['type']>([
  'stream-start',
  'response-metadata',
  'raw',
])

/**
 * Sends a model request again in place, for as long as `retry` says so. The
 * step it belongs to never ends, so the agent keeps all it has done and nothing
 * the user has read is said twice. A reply that breaks off after its first
 * output passes through; the turn chain goes on with that one.
 */
export function retryRequests(retry: RetryRequest): LanguageModelV4Middleware {
  return {
    specificationVersion: 'v4',
    wrapStream: async ({ doStream, params }) => {
      const signal = params.abortSignal ?? new AbortController().signal
      for (;;) {
        let failure: { error: unknown }
        try {
          const result = await doStream()
          const opened = await untilOutput(result.stream)
          if (!opened.failure) return { ...result, stream: opened.stream }
          failure = opened.failure
          if (!(await retry(failure.error, signal))) {
            signal.throwIfAborted()
            return { ...result, stream: opened.stream }
          }
        } catch (error) {
          if (signal.aborted) throw error
          if (!(await retry(error, signal))) {
            signal.throwIfAborted()
            throw error
          }
        }
      }
    },
  }
}

/**
 * Reads up to the first output. `stream` has everything from the beginning;
 * `failure` is set when the provider reported an error instead of any output.
 */
async function untilOutput(
  source: ReadableStream<LanguageModelV4StreamPart>,
): Promise<{
  stream: ReadableStream<LanguageModelV4StreamPart>
  failure?: { error: unknown }
}> {
  const reader = source.getReader()
  const read: LanguageModelV4StreamPart[] = []
  let failure: { error: unknown } | undefined
  let done = false
  for (;;) {
    const next = await reader.read()
    done = next.done
    if (next.done) break
    read.push(next.value)
    if (next.value.type === 'error') failure = { error: next.value.error }
    if (!PREAMBLE.has(next.value.type)) break
  }
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      for (const part of read) controller.enqueue(part)
      if (done) controller.close()
    },
    async pull(controller) {
      const next = await reader.read()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return { stream, failure }
}
