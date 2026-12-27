import { defaultShouldDehydrateQuery, QueryClient } from '@tanstack/react-query'

/**
 * How often a query that could not reach the local Roo server asks again. The
 * server may simply not have started listening yet; a query that gave up on
 * its first failures would leave the page disabled until it is reopened.
 */
export const UNAVAILABLE_RECHECK_MS = 2_000

function isUnreachableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (
    /failed to fetch|fetch failed|networkerror|load failed/i.test(error.message)
  ) {
    return true
  }
  const code = (error as { code?: unknown }).code
  if (
    typeof code === 'string' &&
    /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT)$/.test(code)
  ) {
    return true
  }
  const cause = (error as { cause?: unknown }).cause
  return cause !== undefined && cause !== error && isUnreachableError(cause)
}

export function recheckWhileUnavailable(query: {
  state: { status: string; error?: unknown }
}): number | false {
  return query.state.status === 'error' && isUnreachableError(query.state.error)
    ? UNAVAILABLE_RECHECK_MS
    : false
}

/**
 * Query families holding what was typed or said in a chat. Incognito panels
 * share this cache with the normal profile, and the Roo server on this
 * computer has the live answer, so they are never saved to disk.
 */
const CHAT_TEXT_FAMILIES: readonly unknown[] = ['chat-platform', 'ask-user']

/** The one query client of an extension page. */
export const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: 1000 * 60 * 60 * 24, // 24 hours
        // The Roo server is on this computer and answers without a network.
        networkMode: 'always',
        // Off by default with 'always'; some answers do come from the internet.
        refetchOnReconnect: true,
      },
      mutations: { networkMode: 'always' },
      dehydrate: {
        // `meta: { persist: false }` keeps an answer out of the cache on disk.
        shouldDehydrateQuery: (query) =>
          defaultShouldDehydrateQuery(query) &&
          query.meta?.persist !== false &&
          !CHAT_TEXT_FAMILIES.includes(query.queryKey[0]),
      },
    },
  })
