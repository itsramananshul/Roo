import { expect, it } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import {
  type PersistedClient,
  persistQueryClientRestore,
  persistQueryClientSave,
} from '@tanstack/react-query-persist-client'
import { createQueryClient } from '@/lib/query/query-client'
import { agentBaseUrlQuery } from './chat-platform-queries'

function diskCache() {
  let saved: string | undefined
  return {
    persistClient: async (client: PersistedClient) => {
      saved = JSON.stringify(client)
    },
    restoreClient: async (): Promise<PersistedClient | undefined> =>
      saved ? JSON.parse(saved) : undefined,
    removeClient: async () => {
      saved = undefined
    },
  }
}

const serverOn = (port: number) => ({
  ...agentBaseUrlQuery,
  queryFn: async () => `http://127.0.0.1:${port}`,
})

async function restart(before: QueryClient) {
  const persister = diskCache()
  await persistQueryClientSave({ queryClient: before, persister })
  const after = createQueryClient()
  await persistQueryClientRestore({ queryClient: after, persister })
  return after
}

// The server can start on another port. Files and previews kept asking the
// old one, because the address was restored from disk and never read again.
it('asks for the server address again after a restart', async () => {
  const before = createQueryClient()
  await before.fetchQuery(serverOn(9210))
  before.setQueryData(['memory'], 'kept')

  const after = await restart(before)
  expect(after.getQueryData<string>(['memory'])).toBe('kept')
  expect(await after.fetchQuery(serverOn(9217))).toBe('http://127.0.0.1:9217')
})

it('ignores the address an older version saved', async () => {
  const older = new QueryClient()
  older.setQueryData(
    ['chat-platform', 'agent-base-url'],
    'http://127.0.0.1:9210',
  )

  const after = await restart(older)
  expect(await after.fetchQuery(serverOn(9217))).toBe('http://127.0.0.1:9217')
})
