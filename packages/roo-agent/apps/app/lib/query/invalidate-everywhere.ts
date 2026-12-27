import type { QueryClient, QueryKey } from '@tanstack/react-query'

/**
 * Every open Roo page (side panel, full-page chat, settings) has its own
 * query cache. A change made in one page, like "Scan & refresh" finding new
 * agents, would otherwise leave the others showing stale data until they are
 * reloaded. Pages tell each other which queries to refetch over this channel.
 */
const CHANNEL_NAME = 'roo-query-invalidate'

let channel: BroadcastChannel | null | undefined

function getChannel(): BroadcastChannel | null {
  if (channel === undefined) {
    channel =
      typeof BroadcastChannel === 'undefined'
        ? null
        : new BroadcastChannel(CHANNEL_NAME)
  }
  return channel
}

/** Invalidates `keys` in this page and in every other open Roo page. */
export async function invalidateEverywhere(
  queryClient: QueryClient,
  keys: QueryKey[],
  options: { local?: boolean } = {},
): Promise<void> {
  getChannel()?.postMessage({ keys })
  if (options.local === false) return
  await Promise.all(
    keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
  )
}

/** Refetches the queries other pages report as changed. Returns a cleanup. */
export function listenForInvalidations(queryClient: QueryClient): () => void {
  const current = getChannel()
  if (!current) return () => {}
  const onMessage = (event: MessageEvent) => {
    const keys: unknown = event.data?.keys
    if (!Array.isArray(keys)) return
    for (const queryKey of keys) {
      if (Array.isArray(queryKey)) {
        void queryClient.invalidateQueries({ queryKey })
      }
    }
  }
  current.addEventListener('message', onMessage)
  return () => current.removeEventListener('message', onMessage)
}
