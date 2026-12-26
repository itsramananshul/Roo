import { describe, expect, it } from 'bun:test'
import { ITEMS_WAIT_MAX_MS, waitUntilLoaded } from './crawl'

/**
 * A page whose quiet window is 800 ms, on a clock the test moves: `itemsAt` is
 * when its items appear, `openUntil` when its request is answered.
 */
function slowPage(itemsAt: number, openUntil: number) {
  let time = 0
  return {
    now: () => time,
    requests: {
      urls: () => (time < openUntil ? [`https://a.test/api?t=${time}`] : []),
    },
    wait: async (maxMs: number) => {
      time = Math.min(time + 800, time + maxMs)
      return { count: time >= itemsAt ? 3 : 0, grew: time >= itemsAt }
    },
  }
}

describe('waitUntilLoaded', () => {
  const signal = new AbortController().signal

  it('waits for the items of an answer slower than the quiet window', async () => {
    const page = slowPage(3_600, 3_500)
    const hanging = new Set<string>()
    expect(
      await waitUntilLoaded(
        page.wait,
        page.requests,
        hanging,
        signal,
        page.now,
      ),
    ).toEqual({ count: 3, grew: true })
    expect(hanging.size).toBe(0)
  })

  it('stops after one quiet window when nothing is loading', async () => {
    const page = slowPage(Number.POSITIVE_INFINITY, 0)
    await waitUntilLoaded(page.wait, page.requests, new Set(), signal, page.now)
    expect(page.now()).toBe(800)
  })

  it('waits for a request that never ends only once per crawl', async () => {
    const page = slowPage(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)
    const hanging = new Set<string>()
    const run = () =>
      waitUntilLoaded(page.wait, page.requests, hanging, signal, page.now)
    await run()
    expect(page.now()).toBe(ITEMS_WAIT_MAX_MS)
    await run()
    expect(page.now()).toBe(ITEMS_WAIT_MAX_MS + 800)
  })
})
