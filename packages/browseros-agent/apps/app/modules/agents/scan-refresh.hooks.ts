import type { AgentRoutes, ProviderModelRoutes } from '@browseros/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { useState } from 'react'
import { useAgentServerUrl } from '@/modules/browseros/agent-server-url.hooks'
import { useProvidersQuery } from '@/modules/llm-providers/llm-providers.hooks'
import { AGENT_MODELS_QUERY_KEY, AGENTS_QUERY_KEY } from './agents.hooks'
import type {
  ScanRefreshAgentScan,
  ScanRefreshModelItem,
  ScanRefreshOutcome,
  Settled,
} from './scan-refresh.helpers'

/** Latest provider model-list refresh, read by the chat chooser. */
export const PROVIDER_MODEL_STATUS_QUERY_KEY = 'provider-model-status'

export type ScanRefreshPhase = 'idle' | 'scanning' | 'refreshing'

async function settle<T>(run: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, data: await run() }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function readJson<T>(response: {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as {
    error?: string | { message?: string }
  }
  if (!response.ok) {
    const message =
      typeof body.error === 'string' ? body.error : body.error?.message
    throw new Error(message ?? `Request failed with status ${response.status}`)
  }
  return body as T
}

/**
 * Runs "Scan & refresh": find new CLI agents first (so the refresh covers
 * them), then refresh agent and provider model lists side by side. Each step
 * reports its own failure instead of aborting the others. Afterwards every
 * query the chooser and model pill read is invalidated so they update at once.
 * Nothing here writes a model choice: a selected model that left its list
 * stays selected.
 */
export function useScanAndRefresh() {
  const { baseUrl } = useAgentServerUrl()
  const queryClient = useQueryClient()
  const [phase, setPhase] = useState<ScanRefreshPhase>('idle')

  const mutation = useMutation({
    mutationFn: async (): Promise<ScanRefreshOutcome> => {
      if (!baseUrl) throw new Error('Roo agent server URL is not ready')
      const agents = hc<AgentRoutes>(`${baseUrl}/agents`)
      const providerModels = hc<ProviderModelRoutes>(
        `${baseUrl}/providers/models`,
      )
      setPhase('scanning')
      const scan = await settle(async () =>
        readJson<ScanRefreshAgentScan>(await agents.scan.$post()),
      )
      setPhase('refreshing')
      const [agentModels, providerModelsResult] = await Promise.all([
        settle(async () =>
          readJson<{ agents: ScanRefreshModelItem[] }>(
            await agents.models.refresh.$post(),
          ),
        ),
        settle(async () =>
          readJson<{ providers: ScanRefreshModelItem[] }>(
            await providerModels.refresh.$post(),
          ),
        ),
      ])
      return { scan, agents: agentModels, providers: providerModelsResult }
    },
    onSettled: async () => {
      setPhase('idle')
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [AGENTS_QUERY_KEY] }),
        queryClient.invalidateQueries({ queryKey: [AGENT_MODELS_QUERY_KEY] }),
        queryClient.invalidateQueries({
          queryKey: [PROVIDER_MODEL_STATUS_QUERY_KEY],
        }),
        queryClient.invalidateQueries({
          queryKey: useProvidersQuery.getKey(),
        }),
      ])
    },
  })

  return { ...mutation, phase, ready: Boolean(baseUrl) }
}

/**
 * The server's latest provider model-list refresh. Reading it calls no
 * provider; it is empty until someone runs "Scan & refresh".
 */
export function useProviderModelStatus() {
  const { baseUrl, isLoading } = useAgentServerUrl()
  return useQuery({
    queryKey: [PROVIDER_MODEL_STATUS_QUERY_KEY, baseUrl],
    queryFn: async () => {
      const client = hc<ProviderModelRoutes>(`${baseUrl}/providers/models`)
      const response = await client.status.$get()
      if (!response.ok) throw new Error(`Status ${response.status}`)
      return (await response.json()).providers
    },
    enabled: Boolean(baseUrl) && !isLoading,
    staleTime: Number.POSITIVE_INFINITY,
  })
}
