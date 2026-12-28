import { describe, expect, it } from 'bun:test'
import type { PageWatchRow } from '../../../src/lib/db/schema'
import { BrowserUnavailableError } from '../../../src/lib/watches/page-text'
import {
  checkWatch,
  compareSnapshot,
  isWatchDue,
  selectDueWatches,
  sharesMostLines,
} from '../../../src/lib/watches/watch-checker'
import type {
  PageWatchCheckOutcome,
  PageWatchStore,
} from '../../../src/lib/watches/watch-store'

function watch(overrides: Partial<PageWatchRow> = {}): PageWatchRow {
  return {
    id: 'w1',
    name: 'Pricing',
    url: 'https://example.com/pricing',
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
    ...overrides,
  }
}

const MIN = 60_000

describe('due-watch selection', () => {
  it('treats a never-checked enabled watch as due', () => {
    expect(isWatchDue(watch(), 0)).toBe(true)
  })

  it('skips disabled watches', () => {
    expect(isWatchDue(watch({ enabled: false }), 0)).toBe(false)
  })

  it('keeps checking after the computer clock was set back', () => {
    const w = watch({ lastCheckedAt: 400 * MIN, intervalMinutes: 5 })
    expect(isWatchDue(w, 100 * MIN)).toBe(true)
  })

  it('waits for the interval to elapse', () => {
    const w = watch({ lastCheckedAt: 1_000, intervalMinutes: 5 })
    expect(isWatchDue(w, 1_000 + 5 * MIN - 1)).toBe(false)
    expect(isWatchDue(w, 1_000 + 5 * MIN)).toBe(true)
  })

  it('orders the longest-waiting first', () => {
    const due = selectDueWatches(
      [
        watch({ id: 'recent', lastCheckedAt: 50 * MIN, intervalMinutes: 1 }),
        watch({ id: 'never', lastCheckedAt: null }),
        watch({ id: 'old', lastCheckedAt: 10 * MIN, intervalMinutes: 1 }),
        watch({ id: 'not-due', lastCheckedAt: 99 * MIN, intervalMinutes: 60 }),
      ],
      100 * MIN,
    )
    expect(due.map((w) => w.id)).toEqual(['never', 'old', 'recent'])
  })
})

describe('compareSnapshot', () => {
  it('records a baseline without a change', () => {
    const outcome = compareSnapshot(watch(), ' Price:  $10 \n\n', 5)
    expect(outcome).toMatchObject({
      ok: true,
      changed: false,
      diff: null,
      content: 'Price: $10',
      checkedAt: 5,
    })
  })

  it('ignores whitespace-only differences', () => {
    const first = compareSnapshot(watch(), 'Price: $10', 1)
    const second = compareSnapshot(
      watch({
        lastContent: first.content,
        lastContentHash: first.contentHash,
      }),
      '  Price:   $10\n',
      2,
    )
    expect(second.changed).toBe(false)
  })

  it('diffs a real change', () => {
    const first = compareSnapshot(watch(), 'Plan A\nPrice: $10', 1)
    const second = compareSnapshot(
      watch({
        lastContent: first.content,
        lastContentHash: first.contentHash,
      }),
      'Plan A\nPrice: $12',
      2,
    )
    expect(second.changed).toBe(true)
    expect(second.diff).toContain('-Price: $10')
    expect(second.diff).toContain('+Price: $12')
  })
})

describe('checkWatch', () => {
  function recordingStore(current: PageWatchRow = watch()) {
    const recorded: PageWatchCheckOutcome[] = []
    const store = {
      get: async () => current,
      recordCheck: async (_id: string, outcome: PageWatchCheckOutcome) => {
        recorded.push(outcome)
        return null
      },
    } as unknown as PageWatchStore
    return { store, recorded }
  }

  it('compares against the row as it is now, not the copy listed earlier', async () => {
    const old = compareSnapshot(watch(), 'Price: $10', 1)
    const newer = compareSnapshot(watch(), 'Price: $20', 2)
    const current = watch({
      lastContent: newer.content,
      lastContentHash: newer.contentHash,
    })
    const { store, recorded } = recordingStore(current)
    const result = await checkWatch(
      watch({ lastContent: old.content, lastContentHash: old.contentHash }),
      {
        store,
        readText: async () => 'Price: $20',
        now: () => 3,
      },
    )
    expect(result.outcome).toMatchObject({ ok: true, changed: false })
    expect(recorded[0]).toMatchObject({ ok: true, changed: false })
  })

  it('leaves a watch paused after it was listed alone', async () => {
    const { store, recorded } = recordingStore(watch({ enabled: false }))
    let reads = 0
    const result = await checkWatch(watch(), {
      store,
      readText: async () => {
        reads++
        return 'Price: $20'
      },
      now: () => 3,
    })
    expect(reads).toBe(0)
    expect(result.check).toBeNull()
    expect(recorded).toHaveLength(0)
  })

  it('records a read failure as an error outcome', async () => {
    const { store, recorded } = recordingStore()
    const result = await checkWatch(watch(), {
      store,
      readText: async () => {
        throw new Error('net down')
      },
      now: () => 42,
    })
    expect(result.outcome).toEqual({
      ok: false,
      checkedAt: 42,
      error: 'net down',
    })
    expect(recorded).toHaveLength(1)
  })

  it('leaves the watch as it was when the browser could not read the page', async () => {
    const { store, recorded } = recordingStore()
    const result = await checkWatch(watch(), {
      store,
      readText: async () => {
        throw new BrowserUnavailableError('No window is open')
      },
      now: () => 42,
    })
    expect(result).toEqual({
      outcome: { ok: false, checkedAt: 42, error: 'No window is open' },
      check: null,
    })
    expect(recorded).toHaveLength(0)
  })

  it('shares one in-flight check per watch', async () => {
    const { store, recorded } = recordingStore()
    let reads = 0
    let release: (text: string) => void = () => {}
    const readText = () => {
      reads++
      return new Promise<string>((resolve) => {
        release = resolve
      })
    }
    const a = checkWatch(watch(), { store, readText })
    const b = checkWatch(watch(), { store, readText })
    await Promise.resolve()
    release('hello')
    const [ra, rb] = await Promise.all([a, b])
    expect(reads).toBe(1)
    expect(ra).toBe(rb)
    expect(recorded).toHaveLength(1)
  })
})

describe('sharesMostLines', () => {
  it('knows the same page after a change from another page of the site', () => {
    const page = 'Home\nOrders\nEmail\nPassword\nStatus: ok'
    expect(sharesMostLines(page, page.replace('ok', 'down'))).toBe(true)
    const orders = `Home\nOrders\n${Array.from({ length: 9 }, (_, i) => `Order ${i}`).join('\n')}`
    expect(sharesMostLines(orders, 'Home\nOrders\nEmail\nPassword')).toBe(false)
    expect(sharesMostLines(null, page)).toBe(false)
  })
})
