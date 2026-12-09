import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { compareSnapshot } from '../../../src/lib/watches/watch-checker'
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
    const dir = mkdtempSync(join(tmpdir(), 'browseros-watches-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'db', 'browseros.sqlite') })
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
