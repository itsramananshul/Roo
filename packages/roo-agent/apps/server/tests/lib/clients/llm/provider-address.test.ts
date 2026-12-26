/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { LLMConfig } from '@roo/shared/schemas/llm'
import { generateText, type LanguageModel } from 'ai'
import { createLanguageModel } from '../../../../src/agent/provider-factory'
import { createLLMProvider } from '../../../../src/lib/clients/llm/provider'
import type { ProviderRow } from '../../../../src/lib/db/schema'
import {
  createTranscriptionModel,
  isTranscriptionCapable,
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

type Provider = LLMConfig['provider']
type Address = Pick<LLMConfig, 'baseUrl' | 'resourceName' | 'region'>

const BASE_URL = 'http://127.0.0.1:1234/v1'
const MESSY_BASE_URLS = [
  `${BASE_URL} `,
  ` ${BASE_URL}`,
  `${BASE_URL}\n`,
  `${BASE_URL}/`,
  `${BASE_URL}//`,
  `${BASE_URL}// `,
]

function config(provider: Provider, address: Address) {
  return {
    provider,
    model: 'test-model',
    apiKey: 'fake-key',
    accessKeyId: 'fake-id',
    secretAccessKey: 'fake-secret',
    ...address,
  }
}

async function send(model: LanguageModel): Promise<void> {
  await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(() => {})
}

const pipelines = {
  chat: async (provider: Provider, address: Address) => {
    const { model } = await createLanguageModel({
      ...config(provider, address),
      conversationId: 'c1',
    })
    await send(model)
  },
  'provider test': (provider: Provider, address: Address) =>
    send(createLLMProvider(config(provider, address))),
  dictation: async (provider: Provider, address: Address) => {
    const row = {
      type: provider,
      apiKey: 'fake-key',
      ...address,
    } as ProviderRow
    await transcribeAudio({
      model: createTranscriptionModel(row, 'test-model'),
      audio: new Uint8Array([1]),
      mediaType: 'audio/webm',
    }).catch(() => {})
  },
}

async function requestFor(
  pipeline: keyof typeof pipelines,
  provider: Provider,
  address: Address,
): Promise<string[]> {
  requested = []
  await pipelines[pipeline](provider, address)
  return requested
}

const languageModelProviders: Provider[] = [
  'openai-compatible',
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'azure',
  'lmstudio',
  'ollama',
  'moonshot',
]

const cases: [keyof typeof pipelines, Provider][] = [
  ...languageModelProviders.flatMap(
    (provider): [keyof typeof pipelines, Provider][] => [
      ['chat', provider],
      ['provider test', provider],
    ],
  ),
  ['dictation', 'openai-compatible'],
  ['dictation', 'openai'],
  ['dictation', 'azure'],
]

describe('provider address with stray spaces or slashes', () => {
  it.each(cases)(
    '%s calls the same %s base URL',
    async (pipeline, provider) => {
      const clean = await requestFor(pipeline, provider, { baseUrl: BASE_URL })
      expect(clean).toHaveLength(1)
      expect(clean[0]).toStartWith(`${BASE_URL}/`)

      for (const baseUrl of MESSY_BASE_URLS) {
        expect(await requestFor(pipeline, provider, { baseUrl })).toEqual(clean)
      }
    },
  )

  it.each(['chat', 'provider test', 'dictation'] as const)(
    '%s trims the Azure resource name',
    async (pipeline) => {
      const [url] = await requestFor(pipeline, 'azure', {
        resourceName: ' foo ',
      })
      expect(url).toStartWith('https://foo.openai.azure.com/openai/v1/')
    },
  )

  it.each(['chat', 'provider test'] as const)(
    '%s trims the Bedrock region',
    async (pipeline) => {
      const [url] = await requestFor(pipeline, 'bedrock', {
        region: 'us-east-1 ',
      })
      expect(url).toStartWith(
        'https://bedrock-runtime.us-east-1.amazonaws.com/',
      )
    },
  )

  it('does not offer a compatible server with a blank address for dictation', () => {
    // Its key would otherwise go to the OpenAI default endpoint.
    expect(
      isTranscriptionCapable({
        id: 'p1',
        kind: 'llm',
        type: 'openai-compatible',
        name: 'Local',
        baseUrl: ' ',
        resourceName: null,
        isDefault: false,
        hasApiKey: true,
      }),
    ).toBe(false)
  })
})
