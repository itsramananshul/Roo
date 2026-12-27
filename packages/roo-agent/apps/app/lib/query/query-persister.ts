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
  let lastSaved: string | undefined
  let pendingSnapshot: string | undefined
  const inner = createAsyncStoragePersister({
    storage: {
      getItem: (key) => storage.getItem(key),
      removeItem: async (key) => {
        lastSaved = undefined
        await storage.removeItem(key)
      },
      setItem: async (key, value) => {
        if (pendingSnapshot === lastSaved) return
        await storage.setItem(key, value)
        lastSaved = pendingSnapshot
      },
    },
    throttleTime,
    serialize: (client) => {
      pendingSnapshot = snapshotOf(client)
      return JSON.stringify(client)
    },
  })
  return {
    restoreClient: async () => {
      const restored = await inner.restoreClient()
      lastSaved = restored ? snapshotOf(restored) : undefined
      return restored
    },
    removeClient: inner.removeClient,
    persistClient: inner.persistClient,
  }
}
