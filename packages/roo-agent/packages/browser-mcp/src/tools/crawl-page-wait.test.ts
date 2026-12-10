import { afterEach, describe, expect, it } from 'bun:test'
import { waitForItemsInPage } from './crawl-page'

/**
 * waitForItemsInPage runs in the page. On a page that keeps adding elements
 * (a clock, a live feed) the DOM never goes quiet, so without a cap the crawl
 * waited on that page forever.
 */
describe('waitForItemsInPage on a page that never goes quiet', () => {
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = {
    document: globals.document,
    MutationObserver: globals.MutationObserver,
  }
  afterEach(() => {
    globals.document = saved.document
    globals.MutationObserver = saved.MutationObserver
  })

  it('returns what is there at maxMs', async () => {
    globals.document = {
      documentElement: {},
      querySelectorAll: () => ({ length: 3 }),
    }
    globals.MutationObserver = class {
      private timer: ReturnType<typeof setInterval> | undefined
      constructor(private readonly callback: (mutations: unknown[]) => void) {}
      observe() {
        // A ticker: a new element every 10 ms, forever.
        this.timer = setInterval(
          () => this.callback([{ addedNodes: [{ nodeType: 1 }] }]),
          10,
        )
      }
      disconnect() {
        clearInterval(this.timer)
      }
    }
    const outcome = await Promise.race([
      waitForItemsInPage({
        selector: 'body *',
        before: 1e9,
        quietMs: 50,
        maxMs: 200,
      }),
      Bun.sleep(2_000).then(() => 'still waiting' as const),
    ])
    expect(outcome).toEqual({ count: 3, grew: false })
  })
})
