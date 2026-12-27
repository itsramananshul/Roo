import { queryOptions, useQuery } from '@tanstack/react-query'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'

/**
 * Query keys for the chat-platform features (steer queue, lineage, search,
 * timeline, file previews). One place so invalidation never relies on a
 * hand-written string.
 */
export const CHAT_PLATFORM_QUERY_KEYS = {
  // Not 'agent-base-url': older versions saved that one to disk.
  agentBaseUrl: ['chat-platform', 'session-base-url'] as const,
  steers: (conversationId: string) =>
    ['chat-platform', 'steers', conversationId] as const,
  conversation: (conversationId: string) =>
    ['chat-platform', 'conversation', conversationId] as const,
  storedMessages: (conversationId: string) =>
    ['chat-platform', 'stored-messages', conversationId] as const,
  executionSteps: (conversationId: string) =>
    ['chat-platform', 'execution-steps', conversationId] as const,
  /** Matches every cached search, whatever it was for. */
  searchPrefix: ['chat-platform', 'search'] as const,
  search: (query: string) => ['chat-platform', 'search', query] as const,
  filePreview: (url: string) => ['chat-platform', 'file-preview', url] as const,
}

/**
 * The local agent server's base URL, resolved once and shared by every
 * preview and drawer. It comes from a browser pref that is stable for the
 * session, so it is never refetched. The next start can use another port, so
 * it is never saved to disk either.
 */
export const agentBaseUrlQuery = queryOptions({
  queryKey: CHAT_PLATFORM_QUERY_KEYS.agentBaseUrl,
  queryFn: () => resolveAgentServerUrl(),
  staleTime: Number.POSITIVE_INFINITY,
  retry: 2,
  meta: { persist: false },
})

export function useAgentBaseUrl(): string | undefined {
  const { data } = useQuery(agentBaseUrlQuery)
  return data
}
