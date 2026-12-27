import { expect, it } from 'bun:test'
import { persistQueryClientSubscribe } from '@tanstack/react-query-persist-client'
import { createQueryClient } from './query-client'
import { createQueryPersister } from './query-persister'

it('does not rewrite the saved cache when only answers kept off disk change', async () => {
  let value: string | null = null
  let writes = 0
  const persister = createQueryPersister(
    {
      getItem: async () => value,
      setItem: async (_key, next) => {
        writes++
        value = next
      },
      removeItem: async () => {
        value = null
      },
    },
    1,
  )
  const client = createQueryClient()
  const unsubscribe = persistQueryClientSubscribe({
    queryClient: client,
    persister,
  })
  client.setQueryData(['memory'], 'kept')
  await Bun.sleep(30)
  const initial = writes
  expect(initial).toBeGreaterThan(0)

  for (let i = 0; i < 10; i++) {
    client.setQueryData(['chat-platform', 'steers', 'c1'], [{ id: i }])
    client.setQueryData([...['ask-user', 'pending'], true], [{ id: i }])
    await Bun.sleep(5)
  }
  await Bun.sleep(30)
  expect(writes).toBe(initial)

  client.setQueryData(['memory'], 'changed')
  await Bun.sleep(30)
  expect(writes).toBe(initial + 1)
  unsubscribe()
})

it('tries the same snapshot again after a failed write', async () => {
  let value: string | null = null
  let fail = true
  const persister = createQueryPersister(
    {
      getItem: async () => value,
      setItem: async (_key, next) => {
        if (fail) throw new Error('disk full')
        value = next
      },
      removeItem: async () => {
        value = null
      },
    },
    1,
  )
  const client = createQueryClient()
  const unsubscribe = persistQueryClientSubscribe({
    queryClient: client,
    persister,
  })
  client.setQueryData(['memory'], 'kept')
  await Bun.sleep(30)
  expect(value).toBeNull()
  fail = false

  client.setQueryData(['chat-platform', 'steers', 'c1'], [{ id: 1 }])
  await Bun.sleep(30)
  expect(value).not.toBeNull()
  unsubscribe()
})
