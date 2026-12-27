/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Hono } from 'hono'
import { redactSecrets } from '../../agent/chat-error'
import { logger } from '../../lib/logger'
import {
  fetchProviderModelIds,
  isModelListed,
  type ProviderModelList,
} from '../../lib/providers/provider-models'
import {
  dbProviderStore,
  type ProviderStore,
} from '../../lib/providers/provider-store'
import type { Env } from '../types'

export interface ProviderModelsReportItem {
  providerId: string
  name: string
  type: string
  /** `catalog`: the provider publishes no list, the bundled one still applies. */
  status: 'refreshed' | 'catalog' | 'failed'
  modelCount?: number
  /** The model the provider is saved with. A refresh never changes it. */
  selectedModelId: string | null
  /**
   * Whether the saved model is in the list just fetched; null when no list was
   * fetched. False is shown as "(not in latest list)", never acted on.
   */
  selectedModelListed: boolean | null
  error?: string
  refreshedAt: number
}

/** One provider's part of a refresh, with what `/status` checks it against. */
interface RefreshedProvider {
  item: ProviderModelsReportItem
  /** The address that was asked. */
  baseUrl: string | null
  /** Null when no list was fetched. */
  modelIds: string[] | null
}

/**
 * Live model lists for configured LLM providers, mounted at
 * `/providers/models`. `POST /refresh` asks every provider for its current
 * list; `GET /status` returns the latest refresh so the chat chooser can flag a
 * saved model that has disappeared, without calling any provider itself. It
 * looks up the model saved now, which may have changed since the refresh.
 */
export function createProviderModelRoutes(
  options: {
    store?: Pick<ProviderStore, 'listLlm' | 'getWithCredentials'>
    /** Injected in tests; defaults to the provider's own list endpoint. */
    fetchModels?: (
      provider: NonNullable<
        Awaited<ReturnType<ProviderStore['getWithCredentials']>>
      >,
    ) => Promise<ProviderModelList>
  } = {},
) {
  const store = options.store ?? dbProviderStore
  const fetchModels =
    options.fetchModels ?? ((provider) => fetchProviderModelIds(provider))
  // Latest result per provider id, kept for the server's lifetime.
  let latest = new Map<string, RefreshedProvider>()
  let startedRefreshes = 0
  let latestRefresh = 0

  return new Hono<Env>()
    .get('/status', async (c) => {
      const providers: ProviderModelsReportItem[] = []
      for (const row of await store.listLlm()) {
        const known = latest.get(row.id)
        if (!known) continue
        // A row that now points elsewhere has not been refreshed there yet.
        if (known.item.type !== row.type || known.baseUrl !== row.baseUrl) {
          continue
        }
        providers.push({
          ...known.item,
          name: row.name,
          selectedModelId: row.modelId ?? null,
          selectedModelListed:
            known.modelIds && row.modelId
              ? isModelListed(row.type, row.modelId, known.modelIds)
              : null,
        })
      }
      return c.json({ providers })
    })
    .post('/refresh', async (c) => {
      startedRefreshes += 1
      const refresh = startedRefreshes
      const rows = await store.listLlm()
      const fetched = new Map<string, string[]>()
      const providers = await Promise.all(
        rows.map(async (row): Promise<ProviderModelsReportItem> => {
          const base = {
            providerId: row.id,
            name: row.name,
            type: row.type,
            selectedModelId: row.modelId ?? null,
            refreshedAt: Date.now(),
          }
          let apiKey: string | undefined
          try {
            const full = await store.getWithCredentials(row.id)
            if (!full) throw new Error('Provider was removed')
            apiKey = full.apiKey ?? undefined
            const result = await fetchModels(full)
            if (result.status === 'catalog') {
              return { ...base, status: 'catalog', selectedModelListed: null }
            }
            fetched.set(row.id, result.modelIds)
            return {
              ...base,
              status: 'refreshed',
              modelCount: result.modelIds.length,
              selectedModelListed: row.modelId
                ? isModelListed(row.type, row.modelId, result.modelIds)
                : null,
            }
          } catch (error) {
            const message = redactSecrets(
              error instanceof Error ? error.message : String(error),
              [apiKey],
            )
            logger.warn('Provider model list refresh failed', {
              providerId: row.id,
              type: row.type,
              error: message,
            })
            return {
              ...base,
              status: 'failed',
              selectedModelListed: null,
              error: message,
            }
          }
        }),
      )
      // A slow refresh must not replace the result of one started after it.
      if (refresh > latestRefresh) {
        latestRefresh = refresh
        latest = new Map(
          rows.map((row, index) => [
            row.id,
            {
              item: providers[index],
              baseUrl: row.baseUrl,
              modelIds: fetched.get(row.id) ?? null,
            },
          ]),
        )
      }
      return c.json({ providers })
    })
}
