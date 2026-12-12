import { describe, expect, it } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import {
  invalidateEverywhere,
  listenForInvalidations,
} from './invalidate-everywhere'

const CHANNEL_NAME = 'roo-query-invalidate'

function nextMessage(channel: BroadcastChannel): Promise<unknown> {
  return new Promise((resolve) => {
    channel.addEventListener('message', (event) => resolve(event.data), {
      once: true,
    })
  })
}

describe('invalidateEverywhere', () => {
  it('invalidates here and tells the other open pages', async () => {
    const otherPage = new BroadcastChannel(CHANNEL_NAME)
    try {
      const client = new QueryClient()
      client.setQueryData(['acp-agents', 'url'], { agents: [] })
      const received = nextMessage(otherPage)

      await invalidateEverywhere(client, [['acp-agents']])

      expect(await received).toEqual({ keys: [['acp-agents']] })
      expect(client.getQueryState(['acp-agents', 'url'])?.isInvalidated).toBe(
        true,
      )
    } finally {
      otherPage.close()
    }
  })
})

describe('listenForInvalidations', () => {
  it('invalidates the queries another page reports as changed', async () => {
    const otherPage = new BroadcastChannel(CHANNEL_NAME)
    const client = new QueryClient()
    client.setQueryData(['acp-agents', 'url'], { agents: [] })
    client.setQueryData(['unrelated'], 1)
    const stop = listenForInvalidations(client)
    try {
      otherPage.postMessage({ keys: [['acp-agents']] })
      for (let i = 0; i < 50; i++) {
        if (client.getQueryState(['acp-agents', 'url'])?.isInvalidated) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(client.getQueryState(['acp-agents', 'url'])?.isInvalidated).toBe(
        true,
      )
      expect(client.getQueryState(['unrelated'])?.isInvalidated).toBe(false)
    } finally {
      stop()
      otherPage.close()
    }
  })

  it('ignores malformed messages', async () => {
    const otherPage = new BroadcastChannel(CHANNEL_NAME)
    const client = new QueryClient()
    client.setQueryData(['acp-agents'], 1)
    const stop = listenForInvalidations(client)
    try {
      otherPage.postMessage({ keys: 'acp-agents' })
      otherPage.postMessage(null)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(client.getQueryState(['acp-agents'])?.isInvalidated).toBe(false)
    } finally {
      stop()
      otherPage.close()
    }
  })
})
