import { describe, expect, it } from 'bun:test'
import type { BrowsingMemoryStore } from '../../../src/lib/browsing-memory/browsing-store'
import { createRecallToolFactory } from '../../../src/lib/browsing-memory/recall-tool'

const NOW = Date.UTC(2026, 11, 9, 12)

function fakeStore(search: BrowsingMemoryStore['search']): BrowsingMemoryStore {
  return {
    getSettings: async () => ({
      enabled: true,
      retentionDays: 90,
      excludedDomains: [],
      pausedHosts: [],
    }),
    search,
  } as unknown as BrowsingMemoryStore
}

describe('recall tool', () => {
  it('reports a site it cannot read instead of searching every site', async () => {
    const calls: unknown[] = []
    const tool = createRecallToolFactory(
      fakeStore(async (options) => {
        calls.push(options)
        return []
      }),
      () => NOW,
    )()
    for (const site of ['New York Times', '   ']) {
      const result = await tool.handler(
        { query: 'templates language nothing', site },
        {} as never,
        {} as never,
      )
      expect(result?.isError).toBe(true)
      expect(result?.content[0]?.text).toContain('Could not read site')
    }
    expect(calls).toEqual([])
  })

  it('searches a readable site', async () => {
    const calls: unknown[] = []
    const tool = createRecallToolFactory(
      fakeStore(async (options) => {
        calls.push(options)
        return []
      }),
      () => NOW,
    )()
    const result = await tool.handler(
      { query: 'templates', site: 'nytimes.com' },
      {} as never,
      {} as never,
    )
    expect(result?.isError).toBeUndefined()
    expect(calls).toHaveLength(1)
  })
})
