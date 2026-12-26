import { afterEach, expect, it } from 'bun:test'
import { onlineManager } from '@tanstack/react-query'
import { createQueryClient } from './query-client'

afterEach(() => onlineManager.setOnline(true))

// The Roo server is on this computer, so it answers without Wi-Fi too. Paused
// until the network came back, every page hung and saves went out much later.
it('reads and saves while the computer is offline', async () => {
  const client = createQueryClient()
  onlineManager.setOnline(false)
  const outcome = Promise.all([
    client.fetchQuery({ queryKey: ['memory'], queryFn: async () => 'read' }),
    client
      .getMutationCache()
      .build(client, { mutationFn: async () => 'saved' })
      .execute(undefined),
  ])
  expect(
    await Promise.race([outcome, Bun.sleep(200).then(() => 'paused')]),
  ).toEqual(['read', 'saved'])
})
