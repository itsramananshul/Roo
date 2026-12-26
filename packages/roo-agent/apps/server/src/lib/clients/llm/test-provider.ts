/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { TIMEOUTS } from '@roo/shared/constants/timeouts'
import type { LLMConfig } from '@roo/shared/schemas/llm'
import { streamText } from 'ai'
import { resolveLLMConfig } from './config'
import { createLLMProvider } from './provider'

export interface ProviderTestConfig extends LLMConfig {
  model: string
  upstreamProvider?: string
}

export interface ProviderTestResult {
  success: boolean
  message: string
  responseTime?: number
}

const TEST_PROMPT = "Respond with exactly: 'ok'"

export async function testProviderConnection(
  config: ProviderTestConfig,
  rooId?: string,
  runStreamText: typeof streamText = streamText,
): Promise<ProviderTestResult> {
  const startTime = performance.now()

  try {
    const resolvedConfig = await resolveLLMConfig(config, rooId)
    const model = createLLMProvider(resolvedConfig)

    // AI SDK reports provider failures through onError while textStream ends cleanly.
    let capturedError: unknown = null
    // An aborted stream also ends cleanly, so the timeout is checked by hand.
    const timeout = AbortSignal.timeout(TIMEOUTS.TEST_PROVIDER)
    let answered = false
    const stream = runStreamText({
      model,
      messages: [{ role: 'user', content: TEST_PROMPT }],
      abortSignal: timeout,
      onChunk: () => {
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
    if (timeout.aborted && !answered && !text) {
      throw new Error(
        `The provider did not answer within ${TIMEOUTS.TEST_PROVIDER / 1000} seconds.`,
      )
    }
    const responseTime = Math.round(performance.now() - startTime)

    if (text) {
      const preview = text.length > 100 ? `${text.slice(0, 100)}...` : text
      return {
        success: true,
        message: `Connection successful. Response: "${preview}"`,
        responseTime,
      }
    }

    return {
      success: true,
      message: 'Connection successful. Provider responded.',
      responseTime,
    }
  } catch (error) {
    const responseTime = Math.round(performance.now() - startTime)
    const errorMessage = error instanceof Error ? error.message : String(error)

    return {
      success: false,
      message: `[${config.provider}] ${errorMessage}`,
      responseTime,
    }
  }
}
