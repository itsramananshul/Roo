import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWatchRoutes } from '../../../src/api/routes/watches'
import { closeDb, initializeDb } from '../../../src/lib/db'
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

  function setup(pageText: () => string = () => 'Price: $10') {
    const dir = mkdtempSync(join(tmpdir(), 'roo-watch-routes-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
    return createWatchRoutes({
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
      await routes.request(`/changes?since=${since}`)
    ).json()
    expect(changes.changes).toHaveLength(1)
    expect(changes.changes[0]).toMatchObject({ watchId: watch.id })
    expect(typeof changes.now).toBe('number')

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
    const changes = async (query: string) =>
      (await routes.request(`/changes?${query}`)).json()
    expect(await changes('since=0')).toMatchObject({ changes: [], lastRow: 0 })

    await checkNow()
    text = 'Price: $12'
    await checkNow()
    const before = await changes('since=0')
    expect(before.changes).toHaveLength(1)

    // Asked with a time still to come: the clock was set back since.
    const ahead = Date.now() + 3 * 24 * 60 * 60_000
    text = 'Price: $14'
    await checkNow()
    const { changes: added, lastRow } = await changes(
      `since=${ahead}&after=${before.lastRow}`,
    )
    expect(added).toHaveLength(1)
    expect(added[0].diff).toContain('+Price: $14')

    const next = await changes(`since=${ahead}&after=${lastRow}`)
    expect(next).toMatchObject({ changes: [], lastRow })
  })
})
