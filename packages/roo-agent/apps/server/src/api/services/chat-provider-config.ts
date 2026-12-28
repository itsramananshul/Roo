/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpAgentType } from '@roo/shared/schemas/agent'
import type { LLMConfig } from '@roo/shared/schemas/llm'
import type { ProviderRow } from '../../lib/db/schema'
import { chosenSettings } from '../../lib/providers/chosen-settings'
import type {
  AcpChatRequest,
  HydratedRooChatRequest,
  RooChatRequest,
} from '../types'

export interface ChatProviderLookup {
  get(id: string): Promise<ProviderRow | null>
  getDefault(): Promise<ProviderRow | null>
}

export type HydrationResult =
  | {
      ok: true
      request: HydratedRooChatRequest
      /**
       * Whether the configuration came from a stored row rather than from the
       * request. The caller has to gate on this: supplying the user's
       * credentials is a privilege the request itself does not carry, where
       * sending its own is not.
       */
      usedStoredProvider: boolean
    }
  | { ok: false; error: string }

/** The stored row as an outbound LLM config. Shared with /refine-prompt. */
export function providerRowToLlmConfig(
  row: ProviderRow,
): Partial<LLMConfig> & { model?: string } {
  const { reasoningEffort } = chosenSettings(row)
  return {
    provider: row.type as LLMConfig['provider'],
    providerId: row.id,
    model: row.modelId ?? undefined,
    apiKey: row.apiKey ?? undefined,
    baseUrl: row.baseUrl ?? undefined,
    // 0.2 is the form default every stored row already holds; sending it
    // would change every existing chat and some models refuse a temperature.
    temperature: row.temperature === 0.2 ? undefined : row.temperature,
    headers: row.headers ?? undefined,
    resourceName: row.resourceName ?? undefined,
    region: row.region ?? undefined,
    accessKeyId: row.accessKeyId ?? undefined,
    secretAccessKey: row.secretAccessKey ?? undefined,
    sessionToken: row.sessionToken ?? undefined,
    // A setting the row was never given is null there; the request schema
    // takes it as absent, never null, or a run recorded with it cannot be
    // read back after a restart.
    reasoningEffort: (reasoningEffort ??
      undefined) as LLMConfig['reasoningEffort'],
    reasoningSummary: (row.reasoningSummary ??
      undefined) as LLMConfig['reasoningSummary'],
  }
}

/**
 * Fills a chat request's provider configuration from the stored row.
 *
 * The server owns the provider list and which one is selected, so a client only
 * has to name an id, and with none given the selected provider is used. The
 * row wins over anything sent inline, because it is the source of truth and a
 * client may be holding a copy from before an edit.
 *
 * A request that names nothing the server knows keeps whatever it sent, which
 * is how a client from before this change still works: it ships the whole
 * configuration and never relies on the lookup.
 */
export async function hydrateChatProvider(
  request: RooChatRequest,
  store: ChatProviderLookup,
): Promise<HydrationResult> {
  const namedId = request.target.providerId
  const row = namedId ? await store.get(namedId) : await store.getDefault()

  if (row && row.kind !== 'llm') {
    // Reached by naming an acp agent on the roo path, or by having one
    // selected while the client sends no target. Falling through would run the
    // conversation on some other provider entirely.
    return {
      ok: false,
      error: `Provider ${row.id} is a coding agent and cannot serve a roo chat request`,
    }
  }

  const hydrated = row
    ? { ...request, ...providerRowToLlmConfig(row) }
    : { ...request, providerId: namedId }

  if (!hydrated.provider) {
    return {
      ok: false,
      error: namedId
        ? `Unknown provider ${namedId}`
        : 'No provider given and none is selected',
    }
  }

  const providerId = row?.id ?? namedId
  if (!providerId) {
    return { ok: false, error: 'No provider given and none is selected' }
  }

  return {
    ok: true,
    usedStoredProvider: row !== null,
    request: {
      ...hydrated,
      provider: hydrated.provider,
      contextWindowSize: row?.contextWindow ?? request.contextWindowSize,
      supportsImages: row ? row.supportsImages : request.supportsImages,
      target: { type: 'browseros', providerId },
    },
  }
}

/**
 * The agent request behind a scheduled task that runs on a coding agent, or
 * null when the task runs on an LLM provider.
 *
 * The scheduled-task dialog offers both kinds, but the runner holds only an id
 * and so always asks on the roo path. The row says which kind it is, so the
 * switch is made here; hydrateChatProvider would refuse it, and every run of
 * such a task would fail. An ordinary chat knows its target's kind, so it is
 * left to that refusal.
 */
export async function scheduledAgentRequest(
  request: RooChatRequest,
  store: ChatProviderLookup,
): Promise<AcpChatRequest | null> {
  if (!request.isScheduledTask) return null
  const namedId = request.target.providerId
  const row = namedId ? await store.get(namedId) : await store.getDefault()
  if (row?.kind !== 'acp') return null
  // No modelId: without one the agent runs with the model it is saved with.
  return {
    ...request,
    target: { type: row.type as AcpAgentType, agentId: row.id },
  }
}
