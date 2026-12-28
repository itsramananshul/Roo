/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tabOwnershipOf } from '@roo/browser-core/core/tab-ownership'
import { createBrowsingMemoryRoutes } from '../../../src/api/routes/browsing-memory'
import { createSearchRoutes } from '../../../src/api/routes/search'
import { createMemorySiteRecipeStore } from '../../../src/lib/action-cache/site-recipe-store'
import { BrowsingMemoryCapturer } from '../../../src/lib/browsing-memory/browsing-capture'
import { dbBrowsingMemoryStore as store } from '../../../src/lib/browsing-memory/browsing-store'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbMemoryStore } from '../../../src/lib/memory/memory-store'

const tempDirs: string[] = []

afterEach(async () => {
  closeDb()
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  )
  tempDirs.length = 0
})

function useTempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'roo-browsing-routes-'))
  tempDirs.push(dir)
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
}

const json = (body: unknown, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('/browsing-memory routes', () => {
  it('settings, capture decisions, pause, search and delete everything', async () => {
    useTempDb()
    const app = createBrowsingMemoryRoutes({
      capturer: new BrowsingMemoryCapturer({
        store,
        reader: {
          read: async (_tabId, url) => ({
            kind: 'read',
            url,
            title: 'Octopus facts',
            markdown: 'Octopuses have three hearts.',
          }),
        },
        wait: async () => {},
      }),
    })

    const initial = (await (await app.request('/settings')).json()) as {
      enabled: boolean
      pageCount: number
      defaultExcludedDomains: string[]
    }
    expect(initial).toMatchObject({ enabled: true, pageCount: 0 })
    expect(initial.defaultExcludedDomains).toContain('gov')

    await app.request('/settings', json({ enabled: false }, 'PUT'))
    const off = await app.request(
      '/capture',
      json({ tabId: 1, url: 'https://sea.example/octopus' }),
    )
    expect(await off.json()).toEqual({ status: 'skipped', reason: 'disabled' })

    await app.request('/settings', json({ enabled: true }, 'PUT'))
    const queued = await app.request(
      '/capture',
      json({ tabId: 1, url: 'https://sea.example/octopus' }),
    )
    expect(queued.status).toBe(202)
    for (let i = 0; i < 100 && (await store.countPages()) === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }

    const search = (await (
      await app.request('/search?q=hearts&since=7d')
    ).json()) as { pages: Array<{ title: string }> }
    expect(search.pages.map((page) => page.title)).toEqual(['Octopus facts'])

    const paused = (await (
      await app.request('/pause', json({ host: 'sea.example', paused: true }))
    ).json()) as { pausedHosts: string[] }
    expect(paused.pausedHosts).toEqual(['sea.example'])
    const skipped = await app.request(
      '/capture',
      json({ tabId: 2, url: 'https://sea.example/squid' }),
    )
    expect(await skipped.json()).toEqual({
      status: 'skipped',
      reason: 'paused-site',
    })

    // Excluding a site also forgets what was already remembered from it.
    await app.request(
      '/settings',
      json({ excludedDomains: ['gov', 'sea.example'] }, 'PUT'),
    )
    expect(await store.countPages()).toBe(0)

    await store.upsertPage({
      url: 'https://b.example/',
      host: 'b.example',
      title: 'B',
      content: 'bee',
      visitedAt: Date.now(),
    })
    const cleared = await app.request('/pages', { method: 'DELETE' })
    expect(await cleared.json()).toEqual({ deleted: 1, siteRecipesDeleted: 0 })
  })

  it('does not remember a tab an agent opened', async () => {
    useTempDb()
    const browserSession = {}
    tabOwnershipOf(browserSession).claim(7, {
      id: 'conversation:run',
      label: 'run',
    })
    const app = createBrowsingMemoryRoutes({
      browserSession: browserSession as never,
    })
    const response = await app.request(
      '/capture',
      json({ tabId: 7, url: 'https://example.com/a' }),
    )
    expect(await response.json()).toEqual({
      status: 'skipped',
      reason: 'agent-opened',
    })
  })

  it('remembers what the user opens in a tab an agent is done with', async () => {
    useTempDb()
    const browserSession = {}
    const ownership = tabOwnershipOf(browserSession)
    ownership.setLivenessProbe(() => false)
    ownership.claim(7, { id: 'conversation:ended', label: 'run' })
    const app = createBrowsingMemoryRoutes({
      browserSession: browserSession as never,
    })
    const capture = async () => {
      const response = await app.request(
        '/capture',
        json({ tabId: 7, url: 'https://example.com/a' }),
      )
      return (await response.json()) as { reason?: string }
    }
    // The page the run has just left may only now be captured.
    expect((await capture()).reason).toBe('agent-opened')
    const claim = ownership.get(7)
    if (claim) claim.lastUsedAt = Date.now() - 5 * 60_000
    expect((await capture()).reason).not.toBe('agent-opened')
  })

  it('remembers what the user opens in his own tab that a Full access agent uses', async () => {
    useTempDb()
    const browserSession = {}
    const ownership = tabOwnershipOf(browserSession)
    const agent = { id: 'conversation:run', label: 'run', fullAccess: true }
    expect(ownership.checkDrive(7, agent).ok).toBe(true)
    // One it opened itself is still not his.
    ownership.claim(8, agent)
    const app = createBrowsingMemoryRoutes({
      browserSession: browserSession as never,
    })
    const reasonFor = async (tabId: number) => {
      const response = await app.request(
        '/capture',
        json({ tabId, url: 'https://example.com/a' }),
      )
      return ((await response.json()) as { reason?: string }).reason
    }
    expect(await reasonFor(7)).not.toBe('agent-opened')
    expect(await reasonFor(8)).toBe('agent-opened')
  })

  it('keeps a new pause even when the paused list is full', async () => {
    useTempDb()
    const app = createBrowsingMemoryRoutes()
    const pausedHosts = Array.from(
      { length: 500 },
      (_, index) => `site${index}.example`,
    )
    const saved = await app.request('/settings', json({ pausedHosts }, 'PUT'))
    expect(saved.status).toBe(200)

    const paused = await app.request(
      '/pause',
      json({ host: 'new.example', paused: true }),
    )
    expect(paused.status).toBe(200)
    const body = (await paused.json()) as { pausedHosts: string[] }
    expect(body.pausedHosts).toContain('new.example')
    expect(body.pausedHosts).toHaveLength(500)
  })

  it('saving the list forgets pages kept from a site already on it', async () => {
    useTempDb()
    await store.updateSettings({ excludedDomains: ['gov', 'bücher.de'] })
    // Older versions did not match "bücher.de" and saved its pages.
    await store.upsertPage({
      url: 'https://www.xn--bcher-kva.de/konto',
      host: 'www.xn--bcher-kva.de',
      title: 'Konto',
      content: 'Bestellungen',
      visitedAt: Date.now(),
    })
    const app = createBrowsingMemoryRoutes()
    await app.request(
      '/settings',
      json({ excludedDomains: ['gov', 'bücher.de', 'a.example'] }, 'PUT'),
    )
    expect(await store.countPages()).toBe(0)
  })

  it.each([
    'mybank.example clinic.example',
    'mybank.example # my bank',
    'a.example;b.example',
    'https://a.example/ https://b.example/',
    '"mybank.example"',
  ])(
    'refuses a list with the unreadable line %s and names it',
    async (line) => {
      useTempDb()
      await store.updateSettings({ excludedDomains: ['gov'] })
      const app = createBrowsingMemoryRoutes()
      const response = await app.request(
        '/settings',
        json({ excludedDomains: ['gov', 'fine.example', line] }, 'PUT'),
      )
      expect(response.status).toBe(400)
      const { error } = (await response.json()) as { error: string }
      expect(error).toContain(`Could not read: ${line}`)
      expect(error).not.toContain('fine.example')
      expect((await store.getSettings()).excludedDomains).toEqual(['gov'])
    },
  )

  it('refuses an unreadable site filter instead of searching every site', async () => {
    useTempDb()
    await store.upsertPage({
      url: 'https://c.example/1',
      host: 'c.example',
      title: 'Templates',
      content: 'templates language nothing',
      visitedAt: Date.now(),
    })
    const app = createBrowsingMemoryRoutes()
    const bad = await app.request(
      `/search?q=templates&site=${encodeURIComponent('C example')}`,
    )
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: 'Not a site name' })

    const unknown = await app.request(
      '/search?q=templates&site=unknown.example',
    )
    expect(unknown.status).toBe(200)
    expect((await unknown.json()).pages).toEqual([])
  })

  it('reads the site from a long pasted address', async () => {
    useTempDb()
    const app = createBrowsingMemoryRoutes()
    const response = await app.request(
      '/settings',
      json(
        {
          excludedDomains: [
            '',
            `https://mybank.example/login?next=${'a'.repeat(400)}`,
          ],
        },
        'PUT',
      ),
    )
    expect(response.status).toBe(200)
    expect((await store.getSettings()).excludedDomains).toEqual([
      'mybank.example',
    ])
  })

  it('counts and forgets learned site steps, also with every page', async () => {
    useTempDb()
    const recipes = createMemorySiteRecipeStore()
    const save = (requestKey: string) =>
      recipes.save({
        origin: 'https://shop.test',
        requestKey,
        summary: 's',
        actions: [{ kind: 'navigate', url: 'https://shop.test/' }],
      })
    await save('running shoe')
    await save('blue hat')
    const app = createBrowsingMemoryRoutes({ siteRecipes: recipes })

    expect(await (await app.request('/site-recipes')).json()).toEqual({
      count: 2,
    })
    const forgot = await app.request('/site-recipes', { method: 'DELETE' })
    expect(await forgot.json()).toEqual({ deleted: 2 })
    expect(await recipes.count()).toBe(0)

    await save('running shoe')
    const cleared = await app.request('/pages', { method: 'DELETE' })
    expect(await cleared.json()).toEqual({ deleted: 0, siteRecipesDeleted: 1 })
    expect(await recipes.count()).toBe(0)
  })

  it('finds partial words in memory and pages from the search box', async () => {
    useTempDb()
    await dbMemoryStore.addNote({ text: 'Lisbon trip note' })
    await store.upsertPage({
      url: 'https://lisbon.example/guide',
      host: 'lisbon.example',
      title: 'Lisbon guide',
      content: 'Lisbon travel tips',
      visitedAt: Date.now(),
    })
    const routes = createSearchRoutes()
    const body = (await (await routes.request('/?q=lisb')).json()) as {
      memory: Array<{ text: string }>
      pages: Array<{ title: string }>
    }
    expect(body.memory.map((note) => note.text)).toEqual(['Lisbon trip note'])
    expect(body.pages.map((page) => page.title)).toEqual(['Lisbon guide'])
  })

  it('/search adds "Pages I\'ve seen" next to conversations and memory', async () => {
    const routes = createSearchRoutes({
      conversations: { search: async () => [] },
      memory: { listNotes: async () => [] },
      pages: {
        search: async ({ query }) => [
          {
            id: 'p1',
            url: 'https://a.example/',
            host: 'a.example',
            title: `about ${query}`,
            snippet: query,
            highlights: [[0, query.length]],
            visitedAt: 1,
            visitCount: 1,
          },
        ],
      },
    })
    const body = (await (await routes.request('/?q=kelp')).json()) as {
      pages: Array<{ title: string }>
    }
    expect(body.pages).toEqual([
      expect.objectContaining({ title: 'about kelp' }),
    ])
    const single = (await (await routes.request('/?q=猫')).json()) as {
      pages: Array<{ title: string }>
    }
    expect(single.pages).toEqual([
      expect.objectContaining({ title: 'about 猫' }),
    ])

    const failing = createSearchRoutes({
      conversations: { search: async () => [] },
      memory: { listNotes: async () => [] },
      pages: {
        search: async () => {
          throw new Error('no fts')
        },
      },
    })
    const unavailable = (await (await failing.request('/?q=kelp')).json()) as {
      pages: unknown
    }
    expect(unavailable.pages).toBeNull()
  })
})
