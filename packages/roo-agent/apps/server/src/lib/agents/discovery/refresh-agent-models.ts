/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AcpAgentDefinition } from '../agent-types'

/** Each probe spawns a CLI adapter; a few at a time keeps the machine usable. */
const REFRESH_CONCURRENCY = 3

/** The parts of an ACP probe result a refresh reports on. */
export interface ProbedModels {
  models: Array<{ id: string }>
  error?: { code: string; message: string }
}

export interface AgentModelsRefreshItem {
  agentId: string
  name: string
  type: AcpAgentDefinition['type']
  status: 'refreshed' | 'failed'
  modelCount?: number
  /** The agent's saved default model. A refresh never changes it. */
  selectedModelId: string | null
  /** Whether the saved default is in the new list; null when unknown. */
  selectedModelListed: boolean | null
  error?: string
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index] as T)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  )
  return results
}

/**
 * Re-reads every agent's advertised models through the same ACP probe the
 * `/agents/:id/models` route uses, reporting each agent separately so one
 * broken CLI does not hide the rest. `onProbed` lets the caller store each
 * fresh result in its model cache.
 */
export async function refreshAgentModels<P extends ProbedModels>(options: {
  agents: readonly AcpAgentDefinition[]
  probe: (agent: AcpAgentDefinition) => Promise<P>
  onProbed?: (agent: AcpAgentDefinition, result: P) => void
}): Promise<AgentModelsRefreshItem[]> {
  return mapWithConcurrency(
    options.agents,
    REFRESH_CONCURRENCY,
    async (agent): Promise<AgentModelsRefreshItem> => {
      const base = {
        agentId: agent.id,
        name: agent.name,
        type: agent.type,
        selectedModelId: agent.modelId ?? null,
      }
      try {
        const result = await options.probe(agent)
        options.onProbed?.(agent, result)
        if (result.error) {
          return {
            ...base,
            status: 'failed',
            selectedModelListed: null,
            error: result.error.message,
          }
        }
        const ids = result.models.map((model) => model.id)
        return {
          ...base,
          status: 'refreshed',
          modelCount: ids.length,
          // An empty list means the agent advertises no picker, not that the
          // saved model vanished.
          selectedModelListed:
            agent.modelId && ids.length > 0
              ? ids.includes(agent.modelId)
              : null,
        }
      } catch (error) {
        return {
          ...base,
          status: 'failed',
          selectedModelListed: null,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  )
}
