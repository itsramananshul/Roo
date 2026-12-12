import type { AgentRoutes } from '@roo/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { Feature } from '@/lib/browser/capabilities'
import { invalidateEverywhere } from '@/lib/query/invalidate-everywhere'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import { useCapabilities } from '@/modules/browser/capabilities.hooks'
import type { AcpAgentType, CustomAcpAgentConfig } from './acp-agent-types'
import { computeAgentsSettled } from './agents.helpers'

interface CreateAcpAgentInput {
  name: string
  type: AcpAgentType
  modelId?: string
  reasoningEffort?: string
  workingDirectory?: string
  customConfig?: CustomAcpAgentConfig
}

interface UpdateAcpAgentInput {
  agentId: string
  patch: {
    name?: string
    modelId?: string | null
    reasoningEffort?: string | null
    workingDirectory?: string | null
    customConfig?: CustomAcpAgentConfig
  }
}

export const AGENTS_QUERY_KEY = 'acp-agents'
export const AGENT_MODELS_QUERY_KEY = 'acp-agent-models'

function agentsClient(baseUrl: string) {
  return hc<AgentRoutes>(`${baseUrl}/agents`)
}

// Accept the minimal shape this reads rather than the full `Response`: the Hono
// client returns a `ClientResponse`, which is not structurally the global
// `Response` under the current lib types.
async function agentRequestError(response: {
  status: number
  json: () => Promise<unknown>
}): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  return new Error(
    body.error ?? `Request failed with status ${response.status}`,
  )
}

export function useAcpAgents(enabled = true) {
  const { supports, isLoading: capabilitiesLoading } = useCapabilities()
  const agentsSupported = supports(Feature.AGENT_HARNESS_SUPPORT)
  const {
    baseUrl,
    isLoading: urlLoading,
    error: urlError,
  } = useAgentServerUrl()
  const query = useQuery({
    queryKey: [AGENTS_QUERY_KEY, baseUrl],
    queryFn: async () => {
      const response = await agentsClient(baseUrl as string).index.$get()
      if (!response.ok) throw await agentRequestError(response)
      return response.json()
    },
    enabled: Boolean(baseUrl) && !urlLoading && enabled && agentsSupported,
  })

  return {
    agents: agentsSupported ? (query.data?.agents ?? []) : [],
    loading:
      capabilitiesLoading ||
      (agentsSupported && (query.isLoading || urlLoading)),
    // `loading` (via query.isLoading) briefly reads false on the render the
    // query flips enabled, while `agents` is still empty. `settled` instead
    // stays false until the fetch has succeeded, so callers can tell a
    // not-yet-loaded (or failed) agent list from a genuinely absent one.
    settled: computeAgentsSettled({
      capabilitiesLoading,
      agentsSupported,
      urlLoading,
      agentsQuerySucceeded: query.isSuccess,
    }),
    error: agentsSupported ? (query.error ?? urlError) : null,
    refetch: query.refetch,
  }
}

/**
 * The models a saved coding agent advertises, read only when a picker needs
 * them. The server caches the probe per agent revision, so opening the picker
 * again is cheap even though each miss spawns the CLI once.
 */
export function useAcpAgentModels(agentId: string | undefined, enabled = true) {
  const { baseUrl, isLoading } = useAgentServerUrl()
  return useQuery({
    queryKey: [AGENT_MODELS_QUERY_KEY, baseUrl, agentId],
    queryFn: async () => {
      const response = await agentsClient(baseUrl as string)[
        ':agentId'
      ].models.$get({ param: { agentId: agentId as string } })
      if (!response.ok) throw await agentRequestError(response)
      return response.json()
    },
    enabled: Boolean(baseUrl) && !isLoading && Boolean(agentId) && enabled,
    // The server already caches for ten minutes; this keeps a re-open from
    // refetching at all while the list is stable.
    staleTime: 5 * 60 * 1000,
  })
}

export function useCreateAcpAgent() {
  const { baseUrl, isLoading } = useAgentServerUrl()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (input: CreateAcpAgentInput) => {
      if (!baseUrl || isLoading) {
        throw new Error('Roo agent server URL is not ready')
      }
      const response = await agentsClient(baseUrl).index.$post({ json: input })
      if (!response.ok) throw await agentRequestError(response)
      const result = await response.json()
      return result.agent
    },
    onSuccess: () => invalidateEverywhere(queryClient, [[AGENTS_QUERY_KEY]]),
  })
}

export function useUpdateAcpAgent() {
  const { baseUrl, isLoading } = useAgentServerUrl()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ agentId, patch }: UpdateAcpAgentInput) => {
      if (!baseUrl || isLoading) {
        throw new Error('Roo agent server URL is not ready')
      }
      const response = await agentsClient(baseUrl)[':agentId'].$put({
        param: { agentId },
        json: patch,
      })
      if (!response.ok) throw await agentRequestError(response)
      const result = await response.json()
      return result.agent
    },
    onSuccess: () => invalidateEverywhere(queryClient, [[AGENTS_QUERY_KEY]]),
  })
}

export function useDeleteAcpAgent() {
  const { baseUrl, isLoading } = useAgentServerUrl()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (agentId: string) => {
      if (!baseUrl || isLoading) {
        throw new Error('Roo agent server URL is not ready')
      }
      const response = await agentsClient(baseUrl)[':agentId'].$delete({
        param: { agentId },
      })
      if (!response.ok) throw await agentRequestError(response)
      return response.json()
    },
    onSuccess: () => invalidateEverywhere(queryClient, [[AGENTS_QUERY_KEY]]),
  })
}
