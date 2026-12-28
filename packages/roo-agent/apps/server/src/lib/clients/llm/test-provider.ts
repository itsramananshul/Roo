/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { LLMConfig } from '@roo/shared/schemas/llm'
import { streamText } from 'ai'
import { createLanguageModel } from '../../../agent/provider-factory'
import { buildAgentReasoningConfig } from '../../../agent/reasoning-config'
import { resolveLLMConfig } from './config'

export interface ProviderTestConfig extends LLMConfig {
  model: string
  upstreamProvider?: string
  supportsReasoning?: boolean
}

export interface ProviderTestResult {
  success: boolean
  /** Neither worked nor failed: nothing has answered yet. */
  waiting?: boolean
  message: string
  responseTime?: number
}

const TEST_PROMPT = "Respond with exactly: 'ok'"

/** Upper limit for a test nobody is waiting for any more. */
const ABANDONED_TEST_MS = 10 * 60_000

/** The latest abandoned test of each model, by a hash of its address. */
const abandoned = new Map<string, AbortController>()

export async function testProviderConnection(
  config: ProviderTestConfig,
  rooId?: string,
  runStreamText: typeof streamText = streamText,
  waitMs: number = TIMEOUTS.TEST_PROVIDER,
): Promise<ProviderTestResult> {
  const startTime = performance.now()
  const elapsed = () => Math.round(performance.now() - startTime)
  const request = new AbortController()
  let answered = false

  const run = async (): Promise<ProviderTestResult> => {
    try {
      // The model and the settings a chat would use, so that a test does not
      // pass where the first message fails, or the other way round.
      const resolvedConfig = {
        ...(await resolveLLMConfig(config, rooId)),
        supportsReasoning: config.supportsReasoning,
        conversationId: crypto.randomUUID(),
      }
      const { model } = await createLanguageModel(resolvedConfig)

      // AI SDK reports provider failures through onError while textStream ends cleanly.
      let capturedError: unknown = null
      const stream = runStreamText({
        model,
        ...buildAgentReasoningConfig(resolvedConfig),
        messages: [{ role: 'user', content: TEST_PROMPT }],
        abortSignal: request.signal,
        // An error is an answer. Retrying would hide it, for up to a minute when
        // the provider sends `retry-after`, and look like silence.
        maxRetries: 0,
        onChunk: ({ chunk }) => {
          // Only words count: the SDK also reports that a text begins, which
          // some providers do long before the model has loaded.
          if (/^(text|reasoning)-delta$|^tool-/.test(chunk.type))
            answered = true
        },
        onError: ({ error }) => {
          capturedError = error
        },
      })
      const chunks: string[] = []
      for await (const chunk of stream.textStream) {
        chunks.push(chunk)
      }
      if (capturedError) throw capturedError
      const text = chunks.join('')
      if (!text) return respondedWithoutText(elapsed())
      const preview = text.length > 100 ? `${text.slice(0, 100)}...` : text
      return {
        success: true,
        message: `Connection successful. Response: "${preview}"`,
        responseTime: elapsed(),
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      return {
        success: false,
        message: `[${config.provider}] ${errorMessage}`,
        responseTime: elapsed(),
      }
    }
  }

  const finished = run()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs)
  })
  const result = await Promise.race([finished, timedOut])
  clearTimeout(timer)
  if (result) return result

  if (answered) {
    request.abort()
    return respondedWithoutText(elapsed())
  }
  // Silence is not a failure: a local model can take minutes to load. The
  // request stays open, because Ollama stops loading a model when the client
  // that asked for it leaves, and then no later test could succeed either.
  // One per model is enough for that, so testing again ends the earlier one.
  const key = String(
    Bun.hash(JSON.stringify([config.provider, config.baseUrl, config.model])),
  )
  abandoned.get(key)?.abort()
  abandoned.set(key, request)
  const abandon = setTimeout(() => request.abort(), ABANDONED_TEST_MS)
  abandon.unref?.()
  void finished.then(() => {
    clearTimeout(abandon)
    if (abandoned.get(key) === request) abandoned.delete(key)
  })
  return {
    success: false,
    waiting: true,
    message: `No answer yet after ${Math.round(waitMs / 1000)} seconds. A local model may still be loading. Wait a little, then test again.`,
    responseTime: elapsed(),
  }
}

function respondedWithoutText(responseTime: number): ProviderTestResult {
  return {
    success: true,
    message: 'Connection successful. Provider responded.',
    responseTime,
  }
}
