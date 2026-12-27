import { afterEach, expect, it, jest } from 'bun:test'
import { onlineManager } from '@tanstack/react-query'
import { createQueryClient } from './query-client'

afterEach(() => onlineManager.setOnline(true))

/** Lets the queued promise callbacks run. */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** Moves fake time forward, with the promises before and after settled. */
const pass = async (ms: number) => {
  const step = 250
  for (let done = 0; done < ms; done += step) {
    await flush()
    jest.advanceTimersByTime(Math.min(step, ms - done))
    await flush()
  }
}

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

// The browser opens its pages before the launcher's server listens, and the
// server can need well over the usual seven seconds on a busy computer.
it('keeps asking while the local server is still starting', async () => {
  jest.useFakeTimers()
  try {
    const client = createQueryClient()
    let serverUp = false
    let settled = false
    const outcome = client
      .fetchQuery({
        queryKey: ['providers'],
        queryFn: async () => {
          if (!serverUp) throw new TypeError('Failed to fetch')
          return 'ready'
        },
      })
      .then(
        (value) => {
          settled = true
          return value
        },
        () => {
          settled = true
          return 'gave up'
        },
      )

    await pass(20_000)
    expect(settled).toBe(false)

    serverUp = true
    await pass(60_000)
    expect(await outcome).toBe('ready')
  } finally {
    jest.useRealTimers()
  }
})

it('gives other errors the short retry window', async () => {
  jest.useFakeTimers()
  try {
    const client = createQueryClient()
    let calls = 0
    const outcome = client
      .fetchQuery({
        queryKey: ['bad'],
        queryFn: async () => {
          calls++
          throw new TypeError('Cannot read properties of undefined')
        },
      })
      .catch(() => 'gave up')
    await pass(20_000)
    expect(await outcome).toBe('gave up')
    expect(calls).toBe(4)
  } finally {
    jest.useRealTimers()
  }
})
