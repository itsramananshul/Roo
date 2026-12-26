import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { compareSnapshot } from '../../../src/lib/watches/watch-checker'
import { PageWatchRunner } from '../../../src/lib/watches/watch-runner'
import {
  MAX_CHECKS_PER_WATCH,
  dbPageWatchStore as store,
  toPublicWatch,
} from '../../../src/lib/watches/watch-store'

describe('dbPageWatchStore', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  function useTempDb() {
    const dir = mkdtempSync(join(tmpdir(), 'roo-watches-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
  }

  async function mustGet(id: string) {
    const watch = await store.get(id)
    if (!watch) throw new Error(`watch ${id} missing`)
    return watch
  }

  async function createWatch() {
    return store.create({ name: 'Pricing', url: 'https://example.com/' })
  }

  test('creates with column defaults and hides content publicly', async () => {
    useTempDb()
    const watch = await createWatch()
    expect(watch).toMatchObject({
      intervalMinutes: 60,
      enabled: true,
      notify: true,
      selector: null,
      lastContentHash: null,
    })
    expect(await store.list()).toHaveLength(1)
    expect('lastContent' in toPublicWatch(watch)).toBe(false)
  })

  test('records a baseline, skips unchanged, keeps changes', async () => {
    useTempDb()
    let watch = await createWatch()

    const baseline = compareSnapshot(watch, 'Price: $10', 1000)
    expect(await store.recordCheck(watch.id, baseline)).not.toBeNull()
    watch = await mustGet(watch.id)
    expect(watch.lastContent).toBe('Price: $10')
    expect(watch.lastCheckedAt).toBe(1000)

    const same = compareSnapshot(watch, 'Price:  $10', 2000)
    expect(await store.recordCheck(watch.id, same)).toBeNull()
    watch = await mustGet(watch.id)
    expect(watch.lastCheckedAt).toBe(2000)

    const changed = compareSnapshot(watch, 'Price: $12', 3000)
    const row = await store.recordCheck(watch.id, changed)
    expect(row).toMatchObject({ changed: true, checkedAt: 3000 })
    expect(row?.diff).toContain('+Price: $12')
    watch = await mustGet(watch.id)
    expect(watch.lastChangedAt).toBe(3000)

    expect((await store.listChecks(watch.id)).map((c) => c.checkedAt)).toEqual([
      3000, 1000,
    ])
    const changes = await store.listChangesSince(1500)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ watchId: watch.id, name: 'Pricing' })
    expect(await store.listChangesSince(3000)).toHaveLength(0)
  })

  test('records repeated failures once and clears the error on success', async () => {
    useTempDb()
    const watch = await createWatch()
    const fail = (at: number) => ({
      ok: false as const,
      checkedAt: at,
      error: 'down',
    })
    expect(await store.recordCheck(watch.id, fail(1))).not.toBeNull()
    expect(await store.recordCheck(watch.id, fail(2))).toBeNull()
    expect((await store.get(watch.id))?.lastError).toBe('down')

    await store.recordCheck(watch.id, compareSnapshot(watch, 'ok', 3))
    expect((await store.get(watch.id))?.lastError).toBeNull()
  })

  test('keeps only the newest checks', async () => {
    useTempDb()
    let watch = await createWatch()
    for (let i = 0; i < MAX_CHECKS_PER_WATCH + 5; i++) {
      watch = await mustGet(watch.id)
      await store.recordCheck(
        watch.id,
        compareSnapshot(watch, `version ${i}`, 1000 + i),
      )
    }
    const checks = await store.listChecks(watch.id, 1000)
    expect(checks).toHaveLength(MAX_CHECKS_PER_WATCH)
    expect(checks[0].checkedAt).toBe(1000 + MAX_CHECKS_PER_WATCH + 4)
  })

  test('keeps changes found after the computer clock was set back', async () => {
    useTempDb()
    const { id } = await store.create({
      name: 'Pricing',
      url: 'https://example.com/',
      intervalMinutes: 1,
    })
    const minute = 60_000
    let clock = 10_000 * minute
    let text = ''
    const runner = new PageWatchRunner({
      store,
      now: () => clock,
      readText: async () => text,
    })
    // More history than is kept, all of it while the clock was ahead.
    for (let i = 0; i < MAX_CHECKS_PER_WATCH + 10; i++) {
      clock += minute
      text = `version ${i}`
      await runner.tick()
    }
    expect(await store.listChecks(id)).toHaveLength(MAX_CHECKS_PER_WATCH)

    clock = 5_000 * minute
    text = 'after the clock change'
    await runner.tick()
    clock += minute
    text = 'and once more'
    await runner.tick()

    const checks = await store.listChecks(id, 1000)
    expect(checks).toHaveLength(MAX_CHECKS_PER_WATCH)
    expect(checks.slice(0, 2).map((check) => check.checkedAt)).toEqual([
      5_001 * minute,
      5_000 * minute,
    ])
    const changes = await store.listChangesSince(4_999 * minute)
    expect(changes.slice(-2).map((change) => change.checkedAt)).toEqual([
      5_000 * minute,
      5_001 * minute,
    ])
  })

  test('lists the changes added after the given row of each watch', async () => {
    useTempDb()
    const first = await createWatch()
    const second = await createWatch()
    const added = async (rows: Record<string, number>) =>
      (await store.listChangesAfter(rows)).map((change) => change.checkedAt)
    const check = async (id: string, content: string, at: number) =>
      store.recordCheck(id, compareSnapshot(await mustGet(id), content, at))

    expect(await store.newestCheckRows()).toEqual({})
    await check(first.id, 'a', 9000)
    await check(first.id, 'b', 9001)
    await check(second.id, 'a', 9002)
    await check(second.id, 'b', 9003)
    const rows = await store.newestCheckRows()
    expect(rows).toEqual({ [first.id]: 2, [second.id]: 4 })
    expect(await added({})).toEqual([9001, 9003])
    expect(await added({ [second.id]: 4 })).toEqual([9001])
    expect(await added(rows)).toEqual([])

    // The clock was set back, and a watch with the highest rows was deleted.
    await store.remove(second.id)
    await check(first.id, 'c', 5000)
    expect(await store.newestCheckRows()).toEqual({ [first.id]: 3 })
    expect(await added(rows)).toEqual([5000])
    await check(first.id, 'd', 4000)
    expect(await added(rows)).toEqual([5000, 4000])
  })

  test('changing the url resets the snapshot', async () => {
    useTempDb()
    const watch = await createWatch()
    await store.recordCheck(watch.id, compareSnapshot(watch, 'a', 1))
    const updated = await store.update(watch.id, {
      url: 'https://example.com/other',
    })
    expect(updated?.lastContentHash).toBeNull()
    const renamed = await store.update(watch.id, { name: 'Other' })
    expect(renamed?.name).toBe('Other')
    expect(await store.update('missing', { name: 'x' })).toBeNull()
  })

  test('removing a watch cascades its checks', async () => {
    useTempDb()
    const watch = await createWatch()
    await store.recordCheck(watch.id, compareSnapshot(watch, 'a', 1))
    expect(await store.remove(watch.id)).toBe(true)
    expect(await store.listChecks(watch.id)).toHaveLength(0)
    expect(await store.remove(watch.id)).toBe(false)
  })
})
