/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createAzure } from '@ai-sdk/azure'
import { createOpenAI } from '@ai-sdk/openai'
import type { TranscriptionModelV4 } from '@ai-sdk/provider'
import { resolveAzureBaseUrl } from '../clients/llm/azure-endpoint'
import { resolveProviderHeaders } from '../clients/llm/headers'
import { normalizeProviderAddress } from '../clients/llm/provider-address'
import type { ProviderRow } from '../db/schema'
import type { ProviderStore } from '../providers/provider-store'

/**
 * Speech-to-text for voice input, served by one of the user's own providers.
 *
 * Roo's Chromium build cannot transcribe in the browser (its Web Speech
 * service and on-device engine both return no text), so the side panel records
 * audio and posts it to the local server, which forwards it to an
 * OpenAI-compatible `/audio/transcriptions` endpoint of a provider the user
 * already configured. Nothing here picks a vendor: only provider kinds whose
 * API speaks that protocol are eligible, and the user chooses among them.
 */

/** Provider types whose API exposes OpenAI's `/audio/transcriptions`. */
const TRANSCRIPTION_PROVIDER_TYPES = new Set([
  'openai',
  'openai-compatible',
  'azure',
])

/**
 * The model OpenAI's own API has always served transcriptions with. Other
 * eligible types have no protocol-level default (an OpenAI-compatible server
 * names its own models, and Azure needs the user's deployment name), so for
 * them the user must name the model.
 */
const OPENAI_DEFAULT_TRANSCRIPTION_MODEL = 'whisper-1'

/** OpenAI's documented upload limit for one transcription request. */
export const MAX_TRANSCRIPTION_AUDIO_BYTES = 25 * 1024 * 1024

export interface TranscriptionProviderSummary {
  id: string
  name: string
  type: string
  /** The model used when the request names none, or null when one is required. */
  defaultModel: string | null
  isDefault: boolean
}

type ProviderFields = Pick<
  ProviderRow,
  'id' | 'kind' | 'type' | 'name' | 'baseUrl' | 'resourceName' | 'isDefault'
> & { hasApiKey: boolean }

/**
 * Whether a stored provider can be asked to transcribe. A key is required
 * except on an OpenAI-compatible server, which may be a local one without auth.
 */
export function isTranscriptionCapable(stored: ProviderFields): boolean {
  const row = normalizeProviderAddress(stored)
  if (row.kind !== 'llm' || !TRANSCRIPTION_PROVIDER_TYPES.has(row.type)) {
    return false
  }
  switch (row.type) {
    case 'openai':
      return row.hasApiKey
    case 'openai-compatible':
      return Boolean(row.baseUrl)
    case 'azure':
      return row.hasApiKey && Boolean(row.resourceName || row.baseUrl)
    default:
      return false
  }
}

export function defaultTranscriptionModel(type: string): string | null {
  return type === 'openai' ? OPENAI_DEFAULT_TRANSCRIPTION_MODEL : null
}

export type TranscriptionProviderLookup = Pick<
  ProviderStore,
  'list' | 'getWithCredentials'
>

/** Eligible providers, the selected default first so it is the natural pick. */
export async function listTranscriptionProviders(
  store: TranscriptionProviderLookup,
): Promise<TranscriptionProviderSummary[]> {
  const rows = await store.list()
  return rows
    .filter((row) => isTranscriptionCapable(row))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      defaultModel: defaultTranscriptionModel(row.type),
      isDefault: row.isDefault,
    }))
}

export const NO_TRANSCRIPTION_PROVIDER_MESSAGE =
  'None of your AI providers can transcribe speech. Add an OpenAI provider, or an OpenAI-compatible one whose server offers /audio/transcriptions (for example Groq or a local Whisper server), in Settings → AI & Agents. Then choose it in Settings → Voice.'

/** `name` is what the user called it, unless it was deleted. */
function unavailableProviderMessage(name?: string): string {
  const problem = name
    ? `${name} can’t be used for voice input right now.`
    : 'The provider chosen for voice input isn’t available any more.'
  return `${problem} Choose another one in Settings → Voice.`
}

export type TranscriptionResolution =
  | { ok: true; row: ProviderRow; model: string }
  | {
      ok: false
      code: 'no_provider' | 'unknown_provider' | 'model_required'
      message: string
    }

/**
 * Which provider and model serve this request. A named provider is an explicit
 * choice, so an unknown or ineligible one is an error rather than a silent
 * switch to another account. With none named, the first eligible provider is
 * used (the selected default when it is eligible).
 */
export async function resolveTranscriptionTarget(
  store: TranscriptionProviderLookup,
  request: { providerId?: string; model?: string },
): Promise<TranscriptionResolution> {
  const eligible = await listTranscriptionProviders(store)
  const chosen = request.providerId
    ? eligible.find((provider) => provider.id === request.providerId)
    : eligible[0]

  if (!chosen) {
    if (request.providerId) {
      const rows = await store.list()
      const named = rows.find((row) => row.id === request.providerId)
      return {
        ok: false,
        code: 'unknown_provider',
        message: unavailableProviderMessage(named?.name),
      }
    }
    return {
      ok: false,
      code: 'no_provider',
      message: NO_TRANSCRIPTION_PROVIDER_MESSAGE,
    }
  }

  const model = request.model?.trim() || chosen.defaultModel
  if (!model) {
    return {
      ok: false,
      code: 'model_required',
      message: `${chosen.name} needs a transcription model name. Set one in Settings → Voice.`,
    }
  }

  const row = await store.getWithCredentials(chosen.id)
  if (!row) {
    return {
      ok: false,
      code: 'unknown_provider',
      message: unavailableProviderMessage(),
    }
  }
  return { ok: true, row, model }
}

/**
 * Roo only uses the text. The AI SDK asks most models for `verbose_json`, which
 * the gpt-4o transcription models refuse, and accepts only OpenAI's exact
 * segment fields, which other servers don't send. So this asks for plain JSON
 * and hands the SDK nothing but the text, for servers that answer verbosely
 * anyway.
 */
const textOnlyFetch = (async (
  url: Parameters<typeof fetch>[0],
  init?: RequestInit,
) => {
  if (init?.body instanceof FormData) {
    init.body.set('response_format', 'json')
    init.body.delete('timestamp_granularities[]')
  }
  const response = await fetch(url, init)
  if (!response.ok) return response
  let reply = await response.text()
  try {
    const { text } = JSON.parse(reply)
    if (typeof text === 'string') reply = JSON.stringify({ text })
  } catch {
    // Not JSON: the SDK reports it.
  }
  return new Response(reply, {
    headers: { 'content-type': 'application/json' },
  })
}) as typeof fetch

/** Builds the AI SDK transcription model from the stored row's credentials. */
export function createTranscriptionModel(
  stored: ProviderRow,
  model: string,
): TranscriptionModelV4 {
  const row = normalizeProviderAddress(stored)
  const headers = resolveProviderHeaders(row.headers ?? undefined)
  if (row.type === 'azure') {
    return createAzure({
      fetch: textOnlyFetch,
      ...(headers && { headers }),
      apiKey: row.apiKey ?? undefined,
      ...(row.resourceName && { resourceName: row.resourceName }),
      ...(row.baseUrl && {
        baseURL: resolveAzureBaseUrl(row.baseUrl),
      }),
    }).transcription(model)
  }
  // OpenAI-compatible servers implement the same multipart request, so the
  // OpenAI client pointed at their base URL is the protocol adapter for both.
  return createOpenAI({
    fetch: textOnlyFetch,
    ...(headers && { headers }),
    apiKey: row.apiKey ?? '',
    ...(row.baseUrl && { baseURL: row.baseUrl }),
  }).transcription(model)
}

/**
 * `audio/webm;codecs=opus` → `audio/webm`, the form the upload name needs.
 * Multipart parsing may report a WebM part as `video/webm` (the container is
 * shared), so the top-level type is forced to audio.
 */
export function baseMediaType(mediaType: string): string {
  const base = mediaType.split(';')[0]?.trim().toLowerCase()
  if (!base) return 'audio/webm'
  return base.startsWith('video/') ? `audio/${base.slice(6)}` : base
}

/**
 * The transcription API takes ISO-639-1 (`en`), while the browser reports a
 * BCP 47 tag (`en-US`). Anything that is not a plain language subtag is
 * dropped so the provider detects the language itself.
 */
export function isoLanguage(tag: string | undefined): string | undefined {
  const primary = tag?.trim().split(/[-_]/)[0]?.toLowerCase()
  return primary && /^[a-z]{2,3}$/.test(primary) ? primary : undefined
}

export async function transcribeAudio(input: {
  model: TranscriptionModelV4
  audio: Uint8Array
  mediaType: string
  language?: string
  abortSignal?: AbortSignal
}): Promise<string> {
  const language = isoLanguage(input.language)
  // doGenerate rather than the AI SDK's transcribe(): that helper sniffs the
  // media type from the bytes and has no WebM signature, so it would upload a
  // MediaRecorder clip named audio.wav and the provider would reject it.
  const result = await input.model.doGenerate({
    audio: input.audio,
    mediaType: baseMediaType(input.mediaType),
    abortSignal: input.abortSignal,
    // The Azure adapter reuses OpenAI's option schema; each ignores the other key.
    providerOptions: language
      ? { openai: { language }, azure: { language } }
      : undefined,
  })
  return result.text.trim()
}
