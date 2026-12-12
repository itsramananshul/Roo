import useSWR from 'swr'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'

interface McpServerResponse {
  servers: {
    name: string
    description: string
  }[]
  count: number
}

const getAllManagedServers = async ([hostUrl]: [hostUrl: string]) => {
  const response = await fetch(`${hostUrl}/klavis/servers`)
  const servers = (await response.json()) as McpServerResponse
  return servers
}

export const useGetMCPServersList = () => {
  const { baseUrl: agentServerUrl, isLoading: isUrlLoading } =
    useAgentServerUrl()

  const list = useSWR(
    agentServerUrl ? [agentServerUrl, 'klavis/servers'] : null,
    getAllManagedServers,
    {
      keepPreviousData: true,
    },
  )
  return {
    data: list.data,
    // Still finding the server counts as loading, so the list is not shown
    // as unreachable before it has been asked for.
    isLoading: isUrlLoading || list.isLoading,
  }
}
