import { describe, expect, it } from 'bun:test'
import type { PageWatchRow } from '../../../src/lib/db/schema'
import { PageWatchRunner } from '../../../src/lib/watches/watch-runner'
import type {
  PageWatchCheckOutcome,
  PageWatchStore,
} from '../../../src/lib/watches/watch-store'

function watch(id: string): PageWatchRow {
  return {
    id,
    name: id,
    url: `https://example.com/${id}`,
    selector: null,
    intervalMinutes: 60,
    enabled: true,
    notify: true,
    lastCheckedAt: null,
    lastChangedAt: null,
    lastContentHash: null,
    lastContent: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
  }
}

/** A store whose rows track recorded checks, as the real one does. */
function memoryStore(rows: PageWatchRow[]) {
  const recorded: Array<{ id: string; outcome: PageWatchCheckOutcome }> = []
  const store = {
    list: async () => rows,
    recordCheck: async (id: string, outcome: PageWatchCheckOutcome) => {
      recorded.push({ id, outcome })
      const row = rows.find((candidate) => candidate.id === id)
      if (row) row.lastCheckedAt = outcome.checkedAt
      return null
    },
  } as unknown as PageWatchStore
  return { store, recorded }
}

describe('PageWatchRunner', () => {
  it('reports a slow page as still loading, moves on, and collects it on a later tick', async () => {
    let finishSlow: (text: string) => void = () => {}
    let slowReads = 0
    const { store, recorded } = memoryStore([watch('slow'), watch('fast')])
    const runner = new PageWatchRunner({
      store,
      reportAfterMs: 20,
      readText: (target) => {
        if (target.id === 'fast') return Promise.resolve('fast text')
        slowReads++
        return new Promise<string>((resolve) => {
          finishSlow = resolve
        })
      },
    })

    const first = await runner.tick()
    expect(first.stillLoading).toEqual(['slow'])
    expect(first.checked).toEqual(['fast'])
    // Nothing was recorded as a failure for the slow page.
    expect(recorded.map((entry) => entry.id)).toEqual(['fast'])

    // Still due, so the next tick waits on the same load (no second read).
    const secondTick = runner.tick()
    finishSlow('slow text')
    const second = await secondTick
    expect(second.checked).toEqual(['slow'])
    expect(slowReads).toBe(1)
    expect(recorded.map((entry) => entry.id)).toEqual(['fast', 'slow'])
    expect(recorded[1]?.outcome.ok).toBe(true)
  })

  it('does not repeat a check that finished as the tick began', async () => {
    const rows = [watch('a')]
    const { store, recorded } = memoryStore(rows)
    let clock = 1_000
    // Check now finishes while the tick is reading the list.
    store.list = async () => {
      clock += 5
      return rows.map((row) => ({ ...row, lastCheckedAt: clock }))
    }
    const runner = new PageWatchRunner({
      store,
      now: () => clock,
      readText: async () => 'text',
    })
    expect((await runner.tick()).checked).toEqual([])
    expect(recorded).toEqual([])
  })

  it('does not record an error for a load ended by stopping the runner', async () => {
    const { store, recorded } = memoryStore([watch('hung')])
    const runner = new PageWatchRunner({
      store,
      reportAfterMs: 10,
      // Stands in for a fetch that rejects once the runner's signal aborts.
      readText: () =>
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('The operation was aborted')), 40),
        ),
    })
    const tick = await runner.tick()
    expect(tick.stillLoading).toEqual(['hung'])
    runner.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(recorded).toEqual([])
  })
})
