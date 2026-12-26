/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { LLM_PROVIDERS } from '@roo/shared/schemas/llm'
import { generateText, type LanguageModel } from 'ai'
import { createLanguageModel } from '../../../../src/agent/provider-factory'
import { createLLMProvider } from '../../../../src/lib/clients/llm/provider'
import type { ProviderRow } from '../../../../src/lib/db/schema'
import {
  createTranscriptionModel,
  transcribeAudio,
} from '../../../../src/lib/transcription/transcription-providers'

const realFetch = globalThis.fetch
let requested: string[] = []

beforeEach(() => {
  requested = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    requested.push(input instanceof Request ? input.url : String(input))
    return new Response('{}', { status: 400 })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

const config = {
  provider: LLM_PROVIDERS.AZURE,
  model: 'my-deployment',
  apiKey: 'fake-key',
}

async function send(model: LanguageModel): Promise<void> {
  await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(() => {})
}

/** Every place that builds an Azure client, and the API path it calls. */
const pipelines = [
  {
    name: 'chat',
    path: '/responses',
    call: async (baseUrl: string) => {
      const { model } = await createLanguageModel({
        ...config,
        conversationId: 'c1',
        baseUrl,
      })
      await send(model)
    },
  },
  {
    name: 'provider test',
    path: '/responses',
    call: (baseUrl: string) => send(createLLMProvider({ ...config, baseUrl })),
  },
  {
    name: 'voice input',
    path: '/audio/transcriptions',
    call: async (baseUrl: string) => {
      const row = { type: 'azure', apiKey: 'fake-key', baseUrl } as ProviderRow
      await transcribeAudio({
        model: createTranscriptionModel(row, config.model),
        audio: new Uint8Array([1]),
        mediaType: 'audio/webm',
      }).catch(() => {})
    },
  },
]

describe.each(pipelines)('Azure endpoint URL in $name', ({ path, call }) => {
  it.each([
    'https://foo.openai.azure.com/',
    'https://foo.openai.azure.com',
    'https://foo.cognitiveservices.azure.com/',
    'https://foo.services.ai.azure.com/',
  ])('calls the OpenAI API of the bare endpoint %s', async (baseUrl) => {
    await call(baseUrl)
    expect(requested).toEqual([
      `${new URL(baseUrl).origin}/openai/v1${path}?api-version=v1`,
    ])
  })

  it.each([
    [
      'https://foo.openai.azure.com/openai',
      `https://foo.openai.azure.com/openai/v1${path}?api-version=v1`,
    ],
    [
      'https://foo.openai.azure.com/openai/v1/',
      `https://foo.openai.azure.com/openai/v1${path}`,
    ],
    [
      'https://foo.services.ai.azure.com/api/projects/bar',
      `https://foo.services.ai.azure.com/api/projects/bar/v1${path}`,
    ],
    ['https://gateway.example.com/', `https://gateway.example.com${path}`],
    [
      'https://foo.openai.azure.com.example.com/',
      `https://foo.openai.azure.com.example.com${path}`,
    ],
  ])('leaves %s as it is', async (baseUrl, expected) => {
    await call(baseUrl)
    expect(requested).toEqual([expected])
  })
})
