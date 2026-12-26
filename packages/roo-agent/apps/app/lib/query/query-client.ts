import { QueryClient } from '@tanstack/react-query'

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
    },
  })
