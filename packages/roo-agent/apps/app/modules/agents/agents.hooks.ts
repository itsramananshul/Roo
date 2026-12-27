import type { AgentRoutes } from '@roo/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { hc } from 'hono/client'
import { Feature } from '@/lib/browser/capabilities'
import { invalidateEverywhere } from '@/lib/query/invalidate-everywhere'
import { recheckWhileUnavailable } from '@/lib/query/query-client'
import { serverError } from '@/lib/server-error'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import { useCapabilities } from '@/modules/browser/capabilities.hooks'
import { bumpScheduleRevision } from '@/modules/schedules/schedules.revision'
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
      if (!response.ok) throw await serverError(response)
      return response.json()
    },
    enabled: Boolean(baseUrl) && !urlLoading && enabled && agentsSupported,
    refetchInterval: recheckWhileUnavailable,
    refetchIntervalInBackground: true,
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
      if (!response.ok) throw await serverError(response)
      const data = await response.json()
      const failure = data as unknown as {
        error?: { code?: string; message?: string }
      }
      if (failure?.error) {
        throw new Error(
          failure.error.message ??
            failure.error.code ??
            'Could not load agent models',
        )
      }
      return data
    },
    enabled: Boolean(baseUrl) && !isLoading && Boolean(agentId) && enabled,
    // The server already caches by the agent's revision and forgets failures;
    // a failed probe must not pass for a good answer here.
    staleTime: 5 * 60 * 1000,
    retry: false,
    meta: { persist: false },
  })
}

/** The agents a chat or a task is running on right now. */
export function useWorkingAgentIds(enabled: boolean): string[] {
  const { baseUrl } = useAgentServerUrl()
  const query = useQuery({
    queryKey: ['working-agents', baseUrl],
    queryFn: async (): Promise<{ agentIds: string[] }> => {
      const response = await fetch(`${baseUrl}/chat/runs`)
      if (!response.ok) throw await serverError(response)
      return response.json()
    },
    enabled: Boolean(baseUrl) && enabled,
    gcTime: 0,
  })
  // Only what is so now counts. The answer of an earlier opening is still there
  // until the new one arrives, and after a failed try.
  const isCurrent = enabled && query.isSuccess && !query.isFetching
  return isCurrent ? query.data.agentIds : []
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
      if (!response.ok) throw await serverError(response)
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
      if (!response.ok) throw await serverError(response)
      const result = await response.json()
      return result.agent
    },
    onSuccess: () =>
      invalidateEverywhere(queryClient, [
        [AGENTS_QUERY_KEY],
        [AGENT_MODELS_QUERY_KEY],
      ]),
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
      if (!response.ok) throw await serverError(response)
      return response.json()
    },
    onSuccess: async () => {
      await invalidateEverywhere(queryClient, [[AGENTS_QUERY_KEY]])
      // Scheduled tasks that ran on it now say they need another one.
      await bumpScheduleRevision()
    },
  })
}
