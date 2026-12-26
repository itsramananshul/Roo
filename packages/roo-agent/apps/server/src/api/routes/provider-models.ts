/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Hono } from 'hono'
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

/**
 * Live model lists for configured LLM providers, mounted at
 * `/providers/models`. `POST /refresh` asks every provider for its current
 * list; `GET /status` returns the latest refresh so the chat chooser can flag a
 * saved model that has disappeared, without calling any provider itself.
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
  const latest = new Map<string, ProviderModelsReportItem>()

  return new Hono<Env>()
    .get('/status', async (c) => {
      const ids = new Set((await store.listLlm()).map((row) => row.id))
      return c.json({
        providers: [...latest.values()].filter((item) =>
          ids.has(item.providerId),
        ),
      })
    })
    .post('/refresh', async (c) => {
      const rows = await store.listLlm()
      const providers = await Promise.all(
        rows.map(async (row): Promise<ProviderModelsReportItem> => {
          const base = {
            providerId: row.id,
            name: row.name,
            type: row.type,
            selectedModelId: row.modelId ?? null,
            refreshedAt: Date.now(),
          }
          try {
            const full = await store.getWithCredentials(row.id)
            if (!full) throw new Error('Provider was removed')
            const result = await fetchModels(full)
            if (result.status === 'catalog') {
              return { ...base, status: 'catalog', selectedModelListed: null }
            }
            return {
              ...base,
              status: 'refreshed',
              modelCount: result.modelIds.length,
              selectedModelListed: row.modelId
                ? isModelListed(row.type, row.modelId, result.modelIds)
                : null,
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error)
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
      latest.clear()
      for (const item of providers) latest.set(item.providerId, item)
      return c.json({ providers })
    })
}
