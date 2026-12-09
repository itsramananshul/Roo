import { useQuery } from '@tanstack/react-query'
import { useAgentServerUrl } from '@/modules/browseros/agent-server-url.hooks'
import { fetchRunningConversationIds } from './conversation-run-client'

const RUNNING_CONVERSATIONS_QUERY_KEY = 'running-conversations'

/**
 * Conversations with a turn in flight, for the list's running badges.
 *
 * The panel streams the conversation it is attached to; this list is the only
 * surface that has to notice a run happening in another tab or in a panel that
 * was closed. A cheap poll keeps that cheap, rather than a stream per row.
 */
export function useRunningConversations(enabled = true) {
  const { baseUrl, isLoading } = useAgentServerUrl()
  return useQuery({
    queryKey: [RUNNING_CONVERSATIONS_QUERY_KEY, baseUrl],
    queryFn: ({ signal }) =>
      fetchRunningConversationIds(baseUrl as string, fetch, signal),
    enabled: Boolean(baseUrl) && !isLoading && enabled,
    refetchInterval: 3000,
  })
}
