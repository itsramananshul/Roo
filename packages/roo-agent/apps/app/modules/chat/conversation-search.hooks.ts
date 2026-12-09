import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { resolveAgentServerUrl } from '@/modules/browseros/agent-server-url.helpers'
import type { BrowsingPageHit } from '@/modules/browsing-memory/browsing-memory.api'
import { CHAT_PLATFORM_QUERY_KEYS } from './chat-platform-queries'

/**
 * Client for `GET /search`: message-level hits across stored conversations
 * plus matching memory notes, both from the local server.
 */
export interface ConversationSearchHit {
  conversationId: string
  messageId: string
  role: 'user' | 'assistant' | 'system'
  snippet: string
  highlights: Array<[number, number]>
  score: number
  updatedAt: number
  lastMessagedAt: number
  title?: string
}

export interface MemorySearchHit {
  id: string
  text: string
  kind: string
  pinned: boolean
  updatedAt: number
}

export interface SearchResults {
  conversations: ConversationSearchHit[]
  /** Null when the memory index could not be read (shown as unavailable). */
  memory: MemorySearchHit[] | null
  /**
   * "Pages I've seen" from browsing memory. Null when unreadable; absent from
   * servers that predate browsing memory.
   */
  pages?: BrowsingPageHit[] | null
}

const SEARCH_LIMIT = 30
/** The server refuses longer queries (`q` max in routes/search.ts). */
export const MAX_SEARCH_QUERY_CHARS = 200

/** The query as sent: trimmed and clamped, so a long paste still searches. */
export function searchQueryForServer(query: string): string {
  const trimmed = query.trim()
  if (trimmed.length <= MAX_SEARCH_QUERY_CHARS) return trimmed
  // Whole code points only, then drop a dangling partial word's whitespace.
  let clamped = ''
  for (const char of trimmed) {
    if (clamped.length + char.length > MAX_SEARCH_QUERY_CHARS) break
    clamped += char
  }
  return clamped.trim()
}

async function fetchSearch(query: string): Promise<SearchResults> {
  const base = await resolveAgentServerUrl()
  const params = new URLSearchParams({ q: query, limit: String(SEARCH_LIMIT) })
  const response = await fetch(`${base}/search?${params.toString()}`, {
    cache: 'no-store',
  })
  if (!response.ok) throw new Error(`Search failed (${response.status})`)
  return (await response.json()) as SearchResults
}

/** Searches once the (already debounced) query has text. */
export function useConversationSearch(query: string) {
  const trimmed = searchQueryForServer(query)
  return useQuery({
    queryKey: CHAT_PLATFORM_QUERY_KEYS.search(trimmed),
    queryFn: () => fetchSearch(trimmed),
    enabled: trimmed.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  })
}
