import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import type {
  AsyncStorage,
  PersistedClient,
} from '@tanstack/react-query-persist-client'

function snapshotOf(client: PersistedClient): string {
  const { queries, ...rest } = client.clientState
  return JSON.stringify({
    ...rest,
    // Set fresh on every dehydrate; it says nothing about what is saved.
    queries: queries.map(({ dehydratedAt: _at, ...query }) => query),
  })
}

/**
 * Saves the cache on disk, writing only when what is saved has changed.
 * Polled answers that stay off disk (the steer queue, open questions) still
 * change the cache; without this they rewrite the whole saved cache.
 */
export function createQueryPersister(
  storage: AsyncStorage<string>,
  throttleTime?: number,
) {
  const inner = createAsyncStoragePersister({ storage, throttleTime })
  let lastSaved: string | undefined
  return {
    restoreClient: async () => {
      const restored = await inner.restoreClient()
      lastSaved = restored ? snapshotOf(restored) : undefined
      return restored
    },
    removeClient: async () => {
      lastSaved = undefined
      await inner.removeClient()
    },
    persistClient: (client: PersistedClient) => {
      const snapshot = snapshotOf(client)
      if (snapshot === lastSaved) return Promise.resolve()
      lastSaved = snapshot
      return inner.persistClient(client)
    },
  }
}
