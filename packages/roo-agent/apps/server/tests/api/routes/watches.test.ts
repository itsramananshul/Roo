import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWatchRoutes } from '../../../src/api/routes/watches'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { WatchNotificationClaims } from '../../../src/lib/watches/notification-claims'
import {
  type CheckWatchDeps,
  checkWatch,
} from '../../../src/lib/watches/watch-checker'

// Real store over a temp database: the routes are thin, so exercising them
// end to end against SQLite covers validation and persistence together.
describe('watch routes', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  function setup(
    pageText: () => string = () => 'Price: $10',
    claims?: WatchNotificationClaims,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'roo-watch-routes-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
    return createWatchRoutes({
      claims,
      check: (watch, deps: CheckWatchDeps) =>
        checkWatch(watch, { ...deps, readText: async () => pageText() }),
    })
  }

  function json(method: string, body: unknown) {
    return {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }
  }

  it('creates, lists, updates and deletes', async () => {
    const routes = setup()
    const created = await routes.request(
      '/',
      json('POST', { url: 'https://example.com/pricing', selector: ' ' }),
    )
    expect(created.status).toBe(201)
    const { watch } = await created.json()
    expect(watch).toMatchObject({
      name: 'example.com/pricing',
      selector: null,
      intervalMinutes: 60,
    })
    expect(watch.lastContent).toBeUndefined()

    const listed = await (await routes.request('/')).json()
    expect(listed.watches).toHaveLength(1)

    const patched = await routes.request(
      `/${watch.id}`,
      json('PATCH', { enabled: false, intervalMinutes: 15 }),
    )
    expect((await patched.json()).watch).toMatchObject({
      enabled: false,
      intervalMinutes: 15,
    })

    expect(
      (await routes.request(`/${watch.id}`, { method: 'DELETE' })).status,
    ).toBe(200)
    expect((await routes.request(`/${watch.id}`)).status).toBe(404)
  })

  it('rejects non-http urls and bad intervals', async () => {
    const routes = setup()
    expect(
      (await routes.request('/', json('POST', { url: 'file:///etc/passwd' })))
        .status,
    ).toBe(400)
    expect(
      (
        await routes.request(
          '/',
          json('POST', { url: 'https://example.com', intervalMinutes: 0 }),
        )
      ).status,
    ).toBe(400)
  })

  it('checks now, records history and reports changes since a time', async () => {
    let text = 'Price: $10'
    const routes = setup(() => text)
    const { watch } = await (
      await routes.request('/', json('POST', { url: 'https://example.com' }))
    ).json()

    const first = await (
      await routes.request(`/${watch.id}/check-now`, { method: 'POST' })
    ).json()
    expect(first).toMatchObject({ changed: false, error: null })

    const since = Date.now() - 1
    text = 'Price: $12'
    const second = await (
      await routes.request(`/${watch.id}/check-now`, { method: 'POST' })
    ).json()
    expect(second.changed).toBe(true)
    expect(second.check.diff).toContain('+Price: $12')

    const checks = await (await routes.request(`/${watch.id}/checks`)).json()
    expect(checks.checks).toHaveLength(2)

    const changes = await (
      await routes.request('/changes', json('POST', { since }))
    ).json()
    expect(changes.changes).toHaveLength(1)
    expect(changes.changes[0]).toMatchObject({ watchId: watch.id })

    expect(
      (await routes.request('/missing/check-now', { method: 'POST' })).status,
    ).toBe(404)
  })

  it('reports changes added since the last answer, whatever the clock says', async () => {
    let text = 'Price: $10'
    const routes = setup(() => text)
    const { watch } = await (
      await routes.request('/', json('POST', { url: 'https://example.com' }))
    ).json()
    const checkNow = () =>
      routes.request(`/${watch.id}/check-now`, { method: 'POST' })
    const changes = async (query: unknown) =>
      (await routes.request('/changes', json('POST', query))).json()
    expect(await changes({ after: {} })).toEqual({
      changes: [],
      newestRows: {},
    })

    await checkNow()
    text = 'Price: $12'
    await checkNow()
    const before = await changes({ since: 0 })
    expect(before.changes).toHaveLength(1)

    // The clock was set back since: the new check is dated before the last one.
    const now = Date.now
    Date.now = () => now() - 3 * 24 * 60 * 60_000
    try {
      text = 'Price: $14'
      await checkNow()
    } finally {
      Date.now = now
    }
    const { changes: added, newestRows } = await changes({
      after: before.newestRows,
    })
    expect(added).toHaveLength(1)
    expect(added[0].diff).toContain('+Price: $14')
    expect(newestRows).toEqual({ [watch.id]: added[0].row })
    expect((await changes({ after: newestRows })).changes).toEqual([])
    expect(
      (await routes.request('/changes', json('POST', { after: 3 }))).status,
    ).toBe(400)
  })

  it('grants a notification to one profile and hands it over when not confirmed', async () => {
    let now = 1_000_000
    const claims = new WatchNotificationClaims({
      now: () => now,
      claimTtlMs: 60_000,
    })
    const routes = setup(() => 'Price: $10', claims)
    const price = { watchId: 'w-price', checkId: 'c-price' }
    const claim = async (workerId: string, changes = [price]) =>
      (
        await (
          await routes.request(
            '/notifications/claim',
            json('POST', { workerId, changes }),
          )
        ).json()
      ).statuses
    const ack = (workerId: string, changes = [price]) =>
      routes.request('/notifications/ack', json('POST', { workerId, changes }))

    expect(await claim('one')).toEqual({ 'c-price': 'granted' })
    expect(await claim('two')).toEqual({ 'c-price': 'wait' })

    // The first profile went away before confirming: the next may announce it.
    now += 60_001
    expect(await claim('two')).toEqual({ 'c-price': 'granted' })
    expect((await ack('two')).status).toBe(200)

    expect(await claim('one')).toEqual({ 'c-price': 'done' })
    expect(await claim('two')).toEqual({ 'c-price': 'done' })

    // A second change to the same watch stays quiet for the shared interval.
    const later = { watchId: 'w-price', checkId: 'c-price-2' }
    expect(await claim('one', [later])).toEqual({ 'c-price-2': 'done' })
    now += 15 * 60_000
    expect(await claim('one', [later])).toEqual({ 'c-price-2': 'granted' })
  })

  it('accepts a claim for every change in one poll page', async () => {
    const routes = setup()
    const changes = Array.from({ length: 50 }, (_, index) => ({
      watchId: `w-${index}`,
      checkId: `c-${index}`,
    }))
    const response = await routes.request(
      '/notifications/claim',
      json('POST', { workerId: 'one', changes }),
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { statuses: Record<string, string> }
    expect(Object.keys(body.statuses)).toHaveLength(50)
    expect(Object.values(body.statuses)).toEqual(Array(50).fill('granted'))
  })
})
