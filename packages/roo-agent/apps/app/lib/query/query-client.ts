import { defaultShouldDehydrateQuery, QueryClient } from '@tanstack/react-query'

/**
 * How often a query that could not reach the local Roo server asks again. The
 * server may simply not have started listening yet; a query that gave up on
 * its first failures would leave the page disabled until it is reopened.
 */
export const UNAVAILABLE_RECHECK_MS = 2_000
const MAX_RECHECK_MS = 30_000
const recheckFailures = new WeakMap<
  object,
  { errorCount: number; failures: number }
>()

function isUnreachableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (
    error.name === 'McpPortError' ||
    error.message === 'MCP server port not configured.'
  ) {
    return true
  }
  if (
    error instanceof TypeError &&
    /^(?:failed to fetch|fetch failed|load failed|networkerror(?: when attempting to fetch resource)?\.?)$/i.test(
      error.message,
    )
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
  state: { status: string; error?: unknown; errorUpdateCount?: number }
}): number | false {
  if (
    query.state.status !== 'error' ||
    !isUnreachableError(query.state.error)
  ) {
    if (query.state.status !== 'pending') recheckFailures.delete(query)
    return false
  }
  const previous = recheckFailures.get(query)
  const errorCount =
    query.state.errorUpdateCount ?? (previous?.errorCount ?? 0) + 1
  const failures =
    previous && previous.errorCount === errorCount
      ? previous.failures
      : (previous?.failures ?? 0) + 1
  recheckFailures.set(query, { errorCount, failures })
  return Math.min(
    MAX_RECHECK_MS,
    UNAVAILABLE_RECHECK_MS * 2 ** Math.min(failures - 1, 5),
  )
}

/**
 * Query families holding what was typed or said in a chat, or local file
 * paths. Incognito panels share this cache with the normal profile, and the
 * Roo server on this computer has the live answer, so they are never saved to
 * disk. Keyed by family so answers an older version saved are dropped too.
 */
export const OFF_DISK_FAMILIES: readonly unknown[] = [
  'chat-platform',
  'ask-user',
  'demo-recording',
  'local-file-availability',
]

/** Whether a query stays only in memory, never in the saved cache. */
export function keepsQueryOffDisk(query: {
  queryKey: readonly unknown[]
  meta?: { persist?: unknown }
}): boolean {
  return (
    query.meta?.persist === false ||
    OFF_DISK_FAMILIES.includes(query.queryKey[0])
  )
}

/** How many times a query is tried for an answer that is not a connection failure. */
const RETRIES = 3
/** Connection failures are not final while the local server is still starting. */
const SERVER_START_RETRIES = 6

// With the library's backoff six retries keep asking for about a minute, which
// covers a launcher's server start on a busy computer. Browsers open pages
// before that server listens, and fetch reports it as TypeError('Failed to fetch').
function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  const connectionFailure =
    error instanceof TypeError && error.message === 'Failed to fetch'
  const limit = connectionFailure ? SERVER_START_RETRIES : RETRIES
  return failureCount < limit
}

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
        retry: shouldRetryQuery,
      },
      mutations: { networkMode: 'always' },
      dehydrate: {
        // `meta: { persist: false }` keeps an answer out of the cache on disk.
        shouldDehydrateQuery: (query) =>
          defaultShouldDehydrateQuery(query) && !keepsQueryOffDisk(query),
      },
    },
  })
