import type { ConversationRoutes } from '@roo/server'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { UIMessage } from 'ai'
import { hc } from 'hono/client'
import { announceDeletedConversation } from '@/lib/conversations/deleted-conversation-storage'
import { rememberKnownConversation } from '@/lib/conversations/known-conversation'
import { removeConversationExecutionHistory } from '@/lib/execution-history/storage'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'
import { useAgentServerUrl } from '@/modules/browser/agent-server-url.hooks'
import { CHAT_PLATFORM_QUERY_KEYS } from '@/modules/chat/chat-platform-queries'
import { type ChatAccessMode, parseAccessMode } from '@/modules/chat/chat-types'

export const SERVER_CONVERSATIONS_QUERY_KEY = 'server-conversations'

export interface ServerConversationSummary {
  id: string
  lastMessagedAt: number
  lastUserMessage: string
  /** ACP agent the conversation runs on, when it names one. */
  agentId?: string
  /** LLM provider the conversation is pinned to, when it names one. */
  providerId?: string
  /** Model the conversation is pinned to, when it names one. */
  modelId?: string
}

export interface ServerConversation {
  id: string
  messages: UIMessage[]
  targetType: 'browseros' | 'claude' | 'codex' | 'custom'
  agentId?: string
  providerId?: string
  modelId?: string
  accessMode?: ChatAccessMode
}

async function conversationsClient() {
  const baseUrl = await resolveAgentServerUrl()
  return hc<ConversationRoutes>(`${baseUrl}/conversations`)
}

interface RawConversationSummary {
  id: string
  lastMessagedAt: number
  lastUserMessage?: string | null
  agentId?: string
  providerId?: string
  modelId?: string
}

function toServerConversationSummary(
  conversation: RawConversationSummary,
): ServerConversationSummary {
  rememberKnownConversation(conversation.id)
  return {
    id: conversation.id,
    lastMessagedAt: conversation.lastMessagedAt,
    lastUserMessage: conversation.lastUserMessage ?? '',
    agentId: conversation.agentId,
    providerId: conversation.providerId,
    modelId: conversation.modelId,
  }
}

export async function fetchServerConversations(): Promise<
  ServerConversationSummary[]
> {
  const client = await conversationsClient()
  const response = await client.index.$get()
  if (!response.ok) {
    throw new Error(`Failed to load conversations (${response.status})`)
  }
  const { conversations } = await response.json()
  return conversations.map(toServerConversationSummary)
}

/** History search matches the title and every message the user wrote. */
export async function searchServerConversations(
  query: string,
  signal?: AbortSignal,
): Promise<ServerConversationSummary[]> {
  const baseUrl = await resolveAgentServerUrl()
  const params = new URLSearchParams({ q: query })
  const response = await fetch(
    `${baseUrl}/conversations?${params.toString()}`,
    {
      cache: 'no-store',
      signal,
    },
  )
  if (!response.ok) {
    throw new Error(`Failed to search conversations (${response.status})`)
  }
  const body = (await response.json()) as {
    conversations?: RawConversationSummary[]
  }
  return (body.conversations ?? []).map(toServerConversationSummary)
}

export async function fetchServerConversation(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ServerConversation | null> {
  const client = await conversationsClient()
  const response = await client[':conversationId'].$get(
    { param: { conversationId } },
    { init: { signal } },
  )
  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(`Failed to load conversation (${response.status})`)
  }
  const data = await response.json()
  if (!('conversation' in data)) {
    throw new Error('Failed to load conversation')
  }
  // hc applies a JSON transform to the response type, and UIMessage[]'s union is
  // too deep for the compiler to instantiate through it (TS2589), so the route
  // types messages as plain JSON values (see ConversationJson in the server's
  // conversations route). The runtime shape is UIMessage[] exactly as the
  // server stored it, so assert it here at the JSON boundary.
  const messages = data.conversation.messages as unknown as UIMessage[]
  rememberKnownConversation(data.conversation.id)
  return {
    id: data.conversation.id,
    messages,
    targetType: data.conversation.targetType,
    agentId: data.conversation.agentId,
    providerId: data.conversation.providerId,
    modelId: data.conversation.modelId,
    accessMode: parseAccessMode(data.conversation.accessMode),
  }
}

/** Pins a conversation to a provider/model pair, or clears the pin with null. */
export async function pinServerConversation(
  conversationId: string,
  target: { providerId?: string; modelId?: string } | null,
): Promise<boolean> {
  const client = await conversationsClient()
  const response = target
    ? await client[':conversationId'].pin.$put({
        param: { conversationId },
        json: target,
      })
    : await client[':conversationId'].pin.$delete({
        param: { conversationId },
      })
  // A 404 means the conversation has not been written yet (picking a model
  // before the first turn finishes). The next saved turn records the pin, so
  // this is not an error the user needs to see.
  if (response.status === 404) return false
  if (!response.ok) {
    throw new Error(`Failed to pin conversation (${response.status})`)
  }
  return true
}

/** Deletes only the server row (tolerating 404); leaves execution history. */
export async function deleteServerConversationRow(
  conversationId: string,
): Promise<void> {
  const client = await conversationsClient()
  const response = await client[':conversationId'].$delete({
    param: { conversationId },
  })
  if (!response.ok && response.status !== 404) {
    throw new Error(`Failed to delete conversation (${response.status})`)
  }
}

export async function deleteServerConversation(
  conversationId: string,
): Promise<void> {
  await deleteServerConversationRow(conversationId)
  await announceDeletedConversation(conversationId).catch(() => undefined)
  await removeConversationExecutionHistory(conversationId)
}

export function useServerConversations(
  enabled = true,
  refetchInterval?: number,
) {
  const { baseUrl, isLoading } = useAgentServerUrl()
  return useQuery({
    queryKey: [SERVER_CONVERSATIONS_QUERY_KEY, baseUrl],
    queryFn: fetchServerConversations,
    // Even if discovery failed, let the query report/retry that failure instead
    // of leaving history in a permanently disabled "pending" state.
    enabled: !isLoading && enabled,
    refetchInterval,
  })
}

/** The query should be debounced: the server reads the whole history for it. */
export function useServerConversationSearch(query: string, enabled = true) {
  const { baseUrl, isLoading } = useAgentServerUrl()
  const text = query.trim()
  return useQuery({
    queryKey: [SERVER_CONVERSATIONS_QUERY_KEY, 'search', baseUrl, text],
    queryFn: ({ signal }) => searchServerConversations(text, signal),
    enabled: !isLoading && enabled && text.length > 0,
    staleTime: 5_000,
  })
}

/** The callbacks run even when the list that asked is no longer shown. */
export function useDeleteServerConversation(
  callbacks: {
    onDeleted?: (conversationId: string) => void
    onFailed?: () => void
  } = {},
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteServerConversation,
    onSuccess: (_result, conversationId) => {
      callbacks.onDeleted?.(conversationId)
      // A deleted chat must not come back from a cached search or timeline.
      for (const queryKey of [
        CHAT_PLATFORM_QUERY_KEYS.conversation(conversationId),
        CHAT_PLATFORM_QUERY_KEYS.storedMessages(conversationId),
        CHAT_PLATFORM_QUERY_KEYS.executionSteps(conversationId),
        CHAT_PLATFORM_QUERY_KEYS.steers(conversationId),
        CHAT_PLATFORM_QUERY_KEYS.searchPrefix,
      ]) {
        queryClient.removeQueries({ queryKey })
      }
      return queryClient.invalidateQueries({
        queryKey: [SERVER_CONVERSATIONS_QUERY_KEY],
      })
    },
    onError: () => callbacks.onFailed?.(),
  })
}
