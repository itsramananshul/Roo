import { describe, expect, it } from 'bun:test'
import {
  ACTION_LEDGER_TTL_MS,
  isActionLedgerEntry,
  MemoryActionLedger,
} from './action-ledger'

const start = (key: string, startedAt: number, callerId = 'c1') => ({
  callerId,
  key,
  label: 'Send',
  site: 'https://mail.example',
  kind: 'click',
  startedAt,
})

describe('MemoryActionLedger', () => {
  it('records, settles and discards notes per caller and key', async () => {
    let now = 1_000
    const ledger = new MemoryActionLedger([], { now: () => now })
    await ledger.start(start('k1', now))
    expect(await ledger.find('c1', 'k1')).toMatchObject({ status: 'started' })
    expect(await ledger.find('c2', 'k1')).toBeUndefined()

    now = 2_000
    await ledger.settle('c1', 'k1', 'done')
    expect(await ledger.find('c1', 'k1')).toMatchObject({
      status: 'done',
      updatedAt: 2_000,
    })

    await ledger.discard('c1', 'k1')
    expect(await ledger.find('c1', 'k1')).toBeUndefined()
    // Settling a note that is gone does not bring it back.
    await ledger.settle('c1', 'k1', 'unknown')
    expect(await ledger.find('c1', 'k1')).toBeUndefined()
  })

  it('a fresh start replaces the earlier note', async () => {
    let now = 1_000
    const ledger = new MemoryActionLedger([], { now: () => now })
    await ledger.start(start('k1', now))
    await ledger.settle('c1', 'k1', 'done')
    now = 5_000
    await ledger.start(start('k1', now))
    expect(await ledger.find('c1', 'k1')).toMatchObject({
      status: 'started',
      startedAt: 5_000,
    })
    expect(ledger.entries()).toHaveLength(1)
  })

  it('forgets notes older than the retention period', async () => {
    let now = 0
    const ledger = new MemoryActionLedger([], { now: () => now })
    await ledger.start(start('old', 0))
    now = ACTION_LEDGER_TTL_MS - 1
    expect(await ledger.find('c1', 'old')).toBeDefined()
    now = ACTION_LEDGER_TTL_MS + 1
    expect(await ledger.find('c1', 'old')).toBeUndefined()
    expect(ledger.entries()).toEqual([])
  })

  it('drops the oldest notes past the size cap', async () => {
    const ledger = new MemoryActionLedger([], { maxEntries: 2, now: () => 10 })
    await ledger.start(start('a', 1))
    await ledger.start(start('b', 2))
    await ledger.start(start('c', 3))
    expect(ledger.entries().map((entry) => entry.key)).toEqual(['b', 'c'])
  })

  it('validates notes read back from storage', () => {
    expect(
      isActionLedgerEntry({ ...start('k', 1), status: 'done', updatedAt: 1 }),
    ).toBe(true)
    expect(
      isActionLedgerEntry({ ...start('k', 1), status: 'maybe', updatedAt: 1 }),
    ).toBe(false)
    expect(isActionLedgerEntry({ key: 'k' })).toBe(false)
    expect(isActionLedgerEntry(null)).toBe(false)
  })
})
