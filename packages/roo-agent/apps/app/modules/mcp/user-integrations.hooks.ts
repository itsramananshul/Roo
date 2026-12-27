import { useQuery } from '@tanstack/react-query'
import { forgetDeclinedApps } from '@/lib/declined-apps/storage'
import { mcpServerStorage } from '@/lib/mcp/mcpServerStorage'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

interface UserMCPIntegrationsList {
  integrations: {
    name: string
    is_authenticated: boolean
  }[]
  count: number
}

const INTEGRATIONS_QUERY_KEY = 'klavis-user-integrations'

/**
 * Asks the server to refresh from Klavis only when the user has built-in apps
 * here. Without any, the server answers locally and never contacts Klavis.
 */
export const getUserMCPIntegrations = async (
  hostUrl: string,
): Promise<UserMCPIntegrationsList> => {
  const servers = await mcpServerStorage.getValue().catch(() => [])
  const hasManagedApps = servers.some((server) => server.type === 'managed')
  const response = await fetch(
    `${hostUrl}/klavis/user-integrations${hasManagedApps ? '?refresh=1' : ''}`,
  )
  if (!response.ok) {
    let message = `Failed to load user integrations (${response.status})`
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body.error === 'string') message = body.error
    } catch {}
    throw new Error(message)
  }
  const data = (await response.json()) as UserMCPIntegrationsList
  // Also covers apps connected before, or signed in to again.
  const connected = (data.integrations ?? [])
    .filter((integration) => integration.is_authenticated)
    .map((integration) => integration.name)
  await forgetDeclinedApps(connected).catch(() => {})
  return data
}

export const useGetUserMCPIntegrations = () => {
  const { baseUrl: agentServerUrl } = useAgentServerUrl()

  const query = useQuery({
    queryKey: [INTEGRATIONS_QUERY_KEY, agentServerUrl],
    // biome-ignore lint/style/noNonNullAssertion: guarded by enabled
    queryFn: () => getUserMCPIntegrations(agentServerUrl!),
    enabled: !!agentServerUrl,
    refetchOnWindowFocus: true,
  })

  return {
    data: query.data,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isSuccess: query.isSuccess,
    mutate: query.refetch,
  }
}
