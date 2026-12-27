import { expect, it } from 'bun:test'
import { dehydrate, hydrate, QueryClient } from '@tanstack/react-query'
import { ASK_USER_QUERY_KEYS } from '@/modules/ask-user/ask-user.hooks'
import { CHAT_PLATFORM_QUERY_KEYS } from '@/modules/chat/chat-platform-queries'
import { createQueryClient } from './query-client'
import { createQueryPersister } from './query-persister'

const CHAT_KEYS = [
  CHAT_PLATFORM_QUERY_KEYS.steers('chat-1'),
  CHAT_PLATFORM_QUERY_KEYS.storedMessages('chat-1'),
  [...ASK_USER_QUERY_KEYS.pending, true],
]

/** What the cache on disk holds after this client is saved. */
const saved = (client: QueryClient) => JSON.stringify(dehydrate(client))

// Incognito panels share the cache of the normal profile. A message typed
// while the agent worked, and the agent's questions, stayed on disk there.
it('keeps the text of chats out of the cache on disk', () => {
  const client = createQueryClient()
  for (const key of CHAT_KEYS) client.setQueryData(key, [{ text: 'private' }])
  client.setQueryData(['memory'], 'kept')

  expect(client.getQueryData<unknown>(CHAT_KEYS[0])).toBeDefined()
  expect(saved(client)).toContain('kept')
  expect(saved(client)).not.toContain('private')
  expect(saved(client)).not.toContain('chat-1')
})

it('drops chat text an older version saved', () => {
  const older = new QueryClient()
  for (const key of CHAT_KEYS) older.setQueryData(key, [{ text: 'private' }])
  expect(saved(older)).toContain('private')

  const client = createQueryClient()
  hydrate(client, JSON.parse(saved(older)))
  expect(saved(client)).not.toContain('private')
})

it('drops saved recording steps and local file checks an older version kept', () => {
  const older = new QueryClient()
  older.setQueryData(['demo-recording', 'http://127.0.0.1:9', 'active'], {
    recordingId: 'rec-1',
    steps: [{ label: 'private note' }],
  })
  older.setQueryData(
    [
      'local-file-availability',
      'http://127.0.0.1:9/files/raw?path=%2Ftmp%2Fprivate.pdf',
    ],
    { available: true },
  )
  expect(saved(older)).toContain('private note')
  expect(saved(older)).toContain('private.pdf')

  const client = createQueryClient()
  hydrate(client, JSON.parse(saved(older)))
  expect(saved(client)).not.toContain('private note')
  expect(saved(client)).not.toContain('private.pdf')
})

it('drops saved recording and file checks when restoring the cache', async () => {
  const older = new QueryClient()
  older.setQueryData(['demo-recording', 'http://127.0.0.1:9', 'active'], {
    recordingId: 'rec-1',
    steps: [{ label: 'private note' }],
  })
  older.setQueryData(
    [
      'local-file-availability',
      'http://127.0.0.1:9/files/raw?path=private.pdf',
    ],
    { available: true },
  )
  older.setQueryData(['memory'], 'kept')
  let value: string | null = JSON.stringify({
    timestamp: Date.now(),
    buster: 'test',
    clientState: dehydrate(older),
  })

  const persister = createQueryPersister({
    getItem: async () => value,
    setItem: async (_key, next) => {
      value = next
    },
    removeItem: async () => {
      value = null
    },
  })
  const restored = await persister.restoreClient()
  expect(JSON.stringify(restored)).toContain('kept')
  expect(JSON.stringify(restored)).not.toContain('private note')
  expect(JSON.stringify(restored)).not.toContain('private.pdf')
})
