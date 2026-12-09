import { describe, expect, it } from 'bun:test'
import type { PageWatchRow } from '../../../src/lib/db/schema'
import { createWatchPageToolFactory } from '../../../src/lib/watches/watch-page-tool'
import type {
  PageWatchInput,
  PageWatchStore,
} from '../../../src/lib/watches/watch-store'

function fakeStore() {
  const rows: PageWatchRow[] = []
  const store = {
    list: async () => rows,
    create: async (input: PageWatchInput) => {
      const row = {
        id: `w${rows.length + 1}`,
        selector: null,
        intervalMinutes: 60,
        enabled: true,
        ...input,
      } as PageWatchRow
      rows.push(row)
      return row
    },
    update: async (id: string, patch: Partial<PageWatchRow>) => {
      const row = rows.find((each) => each.id === id)
      if (!row) return null
      Object.assign(row, patch)
      return row
    },
  } as unknown as PageWatchStore
  return { store, rows }
}

function tool(store: PageWatchStore, activeUrl?: string) {
  return createWatchPageToolFactory(store)({
    getBrowserContext: () =>
      activeUrl ? { activeTab: { id: 1, url: activeUrl } } : undefined,
  })
}

const run = (t: ReturnType<typeof tool>, args: Record<string, unknown>) =>
  t.handler(args, {} as never, {} as never)

describe('watch_page tool', () => {
  it('defaults to the active tab', async () => {
    const { store, rows } = fakeStore()
    const result = await run(tool(store, 'https://example.com/a'), {})
    expect(result?.isError).toBeUndefined()
    expect(rows[0]).toMatchObject({
      url: 'https://example.com/a',
      name: 'example.com/a',
    })
  })

  it('refuses when there is no url at all, or a non-http one', async () => {
    const { store, rows } = fakeStore()
    expect((await run(tool(store), {}))?.isError).toBe(true)
    expect(
      (await run(tool(store), { url: 'chrome://settings' }))?.isError,
    ).toBe(true)
    expect(rows).toHaveLength(0)
  })

  it('reuses an existing watch of the same page', async () => {
    const { store, rows } = fakeStore()
    const t = tool(store)
    await run(t, { url: 'https://example.com/', intervalMinutes: 30 })
    await run(t, { url: 'https://example.com/', intervalMinutes: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0].intervalMinutes).toBe(10)
  })
})
