/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Reads the live model list a configured LLM provider publishes, for the
 * "Scan & refresh" action (`POST /providers/models/refresh`).
 *
 * The extension's model pickers draw on the bundled models.dev catalogue,
 * which only changes with a release. This asks the provider itself, with the
 * saved credential, which models it serves right now: listing models is free
 * and never runs one. Providers that publish no list (ChatGPT/Copilot/Qwen
 * subscriptions, Azure deployments, Bedrock's signed API) are reported as
 * `catalog`, meaning their list is still the bundled one, not as failures.
 */

import type { ProviderRow } from '../db/schema'

/** Bounds on one provider's list, which must never hang or flood a refresh. */
const LIST_REQUEST_TIMEOUT_MS = 20_000
const MAX_MODELS = 5_000

/** Documented API roots used when the saved provider has no base URL. */
const DEFAULT_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
}

/** Providers that speak the OpenAI `GET /models` shape. */
const OPENAI_STYLE = new Set([
  'openai',
  'openrouter',
  'openai-compatible',
  'lmstudio',
  'ollama',
  'moonshot',
])

export type ProviderModelList =
  | { status: 'refreshed'; modelIds: string[] }
  | { status: 'catalog'; reason: string }

export type ProviderModelsFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>

type ListableProvider = Pick<
  ProviderRow,
  'type' | 'baseUrl' | 'apiKey' | 'headers'
>

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path}`
}

function idsFrom(
  entries: unknown,
  pick: (entry: Record<string, unknown>) => unknown,
): string[] {
  if (!Array.isArray(entries)) {
    throw new Error('Provider returned an unexpected model list')
  }
  const ids: string[] = []
  for (const entry of entries.slice(0, MAX_MODELS)) {
    if (!entry || typeof entry !== 'object') continue
    const id = pick(entry as Record<string, unknown>)
    if (typeof id === 'string' && id.trim()) ids.push(id.trim())
  }
  return ids
}

/**
 * Fetches the provider's current model ids. Throws with a short reason when
 * the provider cannot be reached or refuses the saved credential.
 */
export async function fetchProviderModelIds(
  provider: ListableProvider,
  fetchImpl: ProviderModelsFetch = fetch,
): Promise<ProviderModelList> {
  const type = provider.type
  const isOpenAiStyle = OPENAI_STYLE.has(type)
  if (!isOpenAiStyle && type !== 'anthropic' && type !== 'google') {
    return {
      status: 'catalog',
      reason: 'This provider publishes no model list; Roo uses its catalogue',
    }
  }
  const base = provider.baseUrl?.trim() || DEFAULT_BASE_URLS[type]
  if (!base) throw new Error('No base URL is configured')

  const headers: Record<string, string> = { ...(provider.headers ?? {}) }
  // A saved header wins over ours, whatever its case, as it does in chat.
  const savedNames = new Set(Object.keys(headers).map((n) => n.toLowerCase()))
  const setUnlessSaved = (name: string, value: string) => {
    if (!savedNames.has(name.toLowerCase())) headers[name] = value
  }
  let url: string
  if (type === 'anthropic') {
    url = joinUrl(base, 'models?limit=1000')
    if (provider.apiKey) setUnlessSaved('x-api-key', provider.apiKey)
    setUnlessSaved('anthropic-version', '2023-06-01')
  } else if (type === 'google') {
    url = joinUrl(base, 'models?pageSize=1000')
    if (provider.apiKey) setUnlessSaved('x-goog-api-key', provider.apiKey)
  } else {
    url = joinUrl(base, 'models')
    if (provider.apiKey) {
      setUnlessSaved('Authorization', `Bearer ${provider.apiKey}`)
    }
  }

  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(LIST_REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 401 || response.status === 403
        ? `The provider refused the saved credential (${response.status})`
        : `The provider answered ${response.status}`,
    )
  }
  const body = (await response.json()) as Record<string, unknown>
  const modelIds =
    type === 'google'
      ? idsFrom(body.models, (entry) =>
          typeof entry.name === 'string'
            ? entry.name.replace(/^models\//, '')
            : undefined,
        )
      : idsFrom(body.data, (entry) => entry.id)
  return { status: 'refreshed', modelIds }
}
