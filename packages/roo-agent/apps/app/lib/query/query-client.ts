import { defaultShouldDehydrateQuery, QueryClient } from '@tanstack/react-query'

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
          defaultShouldDehydrateQuery(query) && query.meta?.persist !== false,
      },
    },
  })
