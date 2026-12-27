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
    get: async (id: string) =>
      rows.find((candidate) => candidate.id === id) ?? null,
    recordCheck: async (id: string, outcome: PageWatchCheckOutcome) => {
      recorded.push({ id, outcome })
      const row = rows.find((candidate) => candidate.id === id)
      if (!row) return null
      row.lastCheckedAt = outcome.checkedAt
      if (!outcome.ok) {
        row.lastError = outcome.error
      } else {
        row.lastError = null
        row.lastContent = outcome.content
        row.lastContentHash = outcome.contentHash
        if (outcome.changed) row.lastChangedAt = outcome.checkedAt
      }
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

  it('does not save the same change twice when Check now ran during the round', async () => {
    const { checkWatch } = await import(
      '../../../src/lib/watches/watch-checker'
    )
    const { hashText } = await import('../../../src/lib/watches/text-diff')
    const rows = [watch('slow'), watch('second')]
    const clock = 100 * 60_000
    for (const row of rows) {
      row.lastContent = 'Price: $10'
      row.lastContentHash = hashText('Price: $10')
      row.lastCheckedAt = 0
    }
    const { store, recorded } = memoryStore(rows)
    let finishSlow: (text: string) => void = () => {}
    let slowStarted = false
    let reads = 0
    const runner = new PageWatchRunner({
      store,
      now: () => clock,
      readText: (target) => {
        reads++
        if (target.id === 'slow') {
          slowStarted = true
          return new Promise<string>((resolve) => {
            finishSlow = resolve
          })
        }
        return Promise.resolve('Price: $20')
      },
    })

    const tick = runner.tick()
    while (!slowStarted) await new Promise((resolve) => setTimeout(resolve, 0))
    await checkWatch(rows[1], {
      store,
      readText: async () => 'Price: $20',
      now: () => clock,
    })
    finishSlow('Price: $10')
    await tick

    const changes = recorded.filter(
      (entry) => entry.outcome.ok && entry.outcome.changed,
    )
    expect(changes.map((entry) => entry.id)).toEqual(['second'])
    expect(reads).toBe(2)
    expect(
      recorded
        .filter((entry) => entry.id === 'second')
        .map((entry) => ({
          changed: entry.outcome.ok && entry.outcome.changed,
        })),
    ).toEqual([{ changed: true }, { changed: false }])
  })

  it('does not open a watch paused while an earlier one was loading', async () => {
    const rows = [watch('slow'), watch('second')]
    rows[0].lastCheckedAt = 0
    rows[1].lastCheckedAt = 0
    const clock = 100 * 60_000
    const { store, recorded } = memoryStore(rows)
    let finishSlow: (text: string) => void = () => {}
    let slowStarted = false
    const read: string[] = []
    const runner = new PageWatchRunner({
      store,
      now: () => clock,
      readText: (target) => {
        read.push(target.id)
        if (target.id === 'slow') {
          slowStarted = true
          return new Promise<string>((resolve) => {
            finishSlow = resolve
          })
        }
        return Promise.resolve('second text')
      },
    })

    const tick = runner.tick()
    while (!slowStarted) await new Promise((resolve) => setTimeout(resolve, 0))
    rows[1].enabled = false
    finishSlow('slow text')
    const result = await tick

    expect(read).toEqual(['slow'])
    expect(result.checked).toEqual(['slow'])
    expect(recorded.some((entry) => entry.id === 'second')).toBe(false)
  })

  it.each([
    [1, 6, [0, 1, 2, 3, 4, 5]],
    [5, 12, [0, 5, 10]],
  ])(
    'keeps an interval of %i minutes when each check takes a couple of seconds',
    async (intervalMinutes, rounds, expected) => {
      const rows = [watch('timed')]
      rows[0].intervalMinutes = intervalMinutes
      let clock = 0
      const { store } = memoryStore(rows)
      const runner = new PageWatchRunner({
        store,
        now: () => clock,
        readText: async () => {
          clock += 2_000
          return 'same text'
        },
      })
      const checkedAtMinutes: number[] = []
      for (let minute = 0; minute < rounds; minute += 1) {
        clock = minute * 60_000
        const tick = await runner.tick()
        if (tick.checked.includes('timed')) checkedAtMinutes.push(minute)
      }
      expect(checkedAtMinutes).toEqual(expected)
    },
  )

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
