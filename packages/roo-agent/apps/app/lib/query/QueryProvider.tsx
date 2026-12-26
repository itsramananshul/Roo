import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import {
  type AsyncStorage,
  PersistQueryClientProvider,
} from '@tanstack/react-query-persist-client'
import { del, get, set } from 'idb-keyval'
import { type FC, type ReactNode, useEffect } from 'react'
import { listenForInvalidations } from './invalidate-everywhere'
import { createQueryClient } from './query-client'

const queryClient = createQueryClient()

const idbStorage: AsyncStorage<string> = {
  getItem: (key: string) => get<string>(key).then((v) => v ?? null),
  setItem: (key: string, value: string) => set(key, value),
  removeItem: (key: string) => del(key),
}

const asyncStoragePersister = createAsyncStoragePersister({
  storage: idbStorage,
})

export const QueryProvider: FC<{ children: ReactNode }> = ({ children }) => {
  useEffect(() => listenForInvalidations(queryClient), [])
  return (
    <PersistQueryClientProvider
      persistOptions={{ persister: asyncStoragePersister }}
      client={queryClient}
    >
      {children}
    </PersistQueryClientProvider>
  )
}
