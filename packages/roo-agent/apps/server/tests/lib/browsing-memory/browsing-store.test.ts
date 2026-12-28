/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BrowsingMemoryCapturer,
  type CaptureOutcome,
} from '../../../src/lib/browsing-memory/browsing-capture'
import {
  forgetExcludedPages,
  parseMarkedSnippet,
  dbBrowsingMemoryStore as store,
} from '../../../src/lib/browsing-memory/browsing-store'
import { DEFAULT_EXCLUDED_DOMAINS } from '../../../src/lib/browsing-memory/exclusions'
import type {
  TabReader,
  TabReadResult,
} from '../../../src/lib/browsing-memory/page-reader'
import { closeDb, getDbHandle, initializeDb } from '../../../src/lib/db'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 9, 12)

const tempDirs: string[] = []

afterEach(async () => {
  closeDb()
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  )
  tempDirs.length = 0
})

function useTempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'roo-browsing-memory-'))
  tempDirs.push(dir)
  initializeDb({ dbPath: join(dir, 'roo.sqlite') })
}

async function page(
  url: string,
  title: string,
  content: string,
  visitedAt = NOW,
) {
  await store.upsertPage({
    url,
    host: new URL(url).hostname,
    title,
    content,
    visitedAt,
  })
}

describe('browsing memory settings', () => {
  it('defaults to on, 90 days and the editable shipped exclusions', async () => {
    useTempDb()
    expect(await store.getSettings()).toEqual({
      enabled: true,
      retentionDays: 90,
      excludedDomains: [...DEFAULT_EXCLUDED_DOMAINS],
      pausedHosts: [],
    })
  })

  it('stores user edits, normalised, and clamps retention', async () => {
    useTempDb()
    const next = await store.updateSettings({
      enabled: true,
      retentionDays: 100_000,
      excludedDomains: ['*.Example.com', 'gov', 'gov'],
    })
    expect(next).toMatchObject({
      enabled: true,
      retentionDays: 3650,
      excludedDomains: ['example.com', 'gov'],
    })
    expect(await store.getSettings()).toEqual(next)
  })
})

describe('browsing memory search', () => {
  it('ranks a title match above a body-only match and returns highlights', async () => {
    useTempDb()
    await page(
      'https://blog.example/body',
      'Weekend notes',
      'Somewhere in here we mention sourdough once, among many other unrelated words about gardening and travel.',
    )
    await page(
      'https://bake.example/guide',
      'The sourdough guide',
      'Feed the starter, then wait for it to double before mixing.',
    )

    const hits = await store.search({ query: 'sourdough', now: NOW })
    expect(hits.map((hit) => hit.url)).toEqual([
      'https://bake.example/guide',
      'https://blog.example/body',
    ])
    const body = hits[1]
    expect(body.snippet).toContain('sourdough')
    expect(body.highlights.length).toBeGreaterThan(0)
    const [start, end] = body.highlights[0]
    expect(body.snippet.slice(start, end).toLowerCase()).toBe('sourdough')
  })

  it('finds Chinese, Japanese, Korean and Thai words inside a page', async () => {
    useTempDb()
    await page(
      'https://ai.example/future',
      '人工智能的未来',
      '文章讨论了机器学习和人工智能的发展。',
    )
    await page(
      'https://jp.example/tokyo',
      '東京の天気',
      '今日の東京は晴れです。猫もいます。',
    )
    await page(
      'https://kr.example/seoul',
      '서울의 날씨',
      '오늘 서울은 맑습니다.',
    )
    await page(
      'https://th.example/bangkok',
      'ประเทศไทย',
      'สวัสดี ช่วยหาโรงแรมในกรุงเทพ',
    )

    for (const [query, url] of [
      ['人工智能', 'https://ai.example/future'],
      ['智能', 'https://ai.example/future'],
      ['東京', 'https://jp.example/tokyo'],
      ['天気', 'https://jp.example/tokyo'],
      ['猫', 'https://jp.example/tokyo'],
      ['서울', 'https://kr.example/seoul'],
      ['ไทย', 'https://th.example/bangkok'],
      ['โรงแรม', 'https://th.example/bangkok'],
    ] as const) {
      const hits = await store.search({ query, now: NOW })
      expect(hits.map((hit) => hit.url)).toEqual([url])
    }
    const [cat] = await store.search({ query: '猫', now: NOW })
    expect(cat?.snippet).toContain('猫')
    expect(cat?.highlights.length).toBeGreaterThan(0)
  })

  it('prefers pages matching more of the query', async () => {
    useTempDb()
    await page('https://a.example/1', 'One', 'quantum computing basics')
    await page('https://a.example/2', 'Two', 'quantum entanglement and qubits')
    const hits = await store.search({ query: 'quantum qubits', now: NOW })
    expect(hits[0].url).toBe('https://a.example/2')
  })

  it('filters by since and site, and treats punctuation as text', async () => {
    useTempDb()
    await page(
      'https://news.example/old',
      'Rust',
      'rust release',
      NOW - 20 * DAY,
    )
    await page('https://news.example/new', 'Rust', 'rust release', NOW - DAY)
    await page('https://other.example/new', 'Rust', 'rust release', NOW - DAY)

    const recent = await store.search({
      query: 'rust',
      since: NOW - 7 * DAY,
      now: NOW,
    })
    expect(recent.map((hit) => hit.url).sort()).toEqual([
      'https://news.example/new',
      'https://other.example/new',
    ])
    const onSite = await store.search({
      query: 'rust',
      site: 'example',
      now: NOW,
    })
    expect(onSite).toHaveLength(3)
    const oneSite = await store.search({
      query: 'rust "NEAR(',
      site: 'other.example',
      now: NOW,
    })
    expect(oneSite.map((hit) => hit.url)).toEqual(['https://other.example/new'])
  })

  it('filters by a site typed with accents or non-Latin letters', async () => {
    useTempDb()
    await page('https://www.bücher.de/neu', 'Neu', 'x words')
    await page('https://उदाहरण.भारत/1', 'Hindi', 'x words')
    await page('https://a.example/1', 'A1', 'x words')

    const titles = async (site: string) =>
      (await store.search({ query: 'words', site, now: NOW })).map(
        (hit) => hit.title,
      )
    expect(await titles('bücher.de')).toEqual(['Neu'])
    expect(await titles('उदाहरण.भारत')).toEqual(['Hindi'])
  })

  it('finds pages by Hindi, Turkish dotted I and decomposed accented words', async () => {
    useTempDb()
    await page('https://hi.example/1', 'हिन्दी समाचार', 'दिल्ली में हिन्दी')
    await page('https://tr.example/1', 'İstanbul guide', 'İzmir')
    await page('https://fr.example/1', 'Café résumé', 'résumé')
    const titles = async (query: string) =>
      (await store.search({ query, now: NOW })).map((hit) => hit.title)
    expect(await titles('हिन्दी')).toEqual(['हिन्दी समाचार'])
    expect(await titles('दिल्ली')).toEqual(['हिन्दी समाचार'])
    expect(await titles('İstanbul')).toEqual(['İstanbul guide'])
    expect(await titles('İzmir')).toEqual(['İstanbul guide'])
    expect(await titles('résumé')).toEqual(['Café résumé'])
    expect(await titles('re\u0301sume\u0301')).toEqual(['Café résumé'])
  })

  it('matches an underscore site literally rather than as a LIKE wildcard', async () => {
    useTempDb()
    await page('http://my_shop.test/a', 'Shop', 'words here', NOW)
    await page('http://myxshop.test/b', 'Lookalike', 'words here', NOW)
    const hits = await store.search({
      query: 'words',
      site: 'my_shop.test',
      now: NOW,
    })
    expect(hits.map((hit) => hit.title)).toEqual(['Shop'])
  })

  it('lists recent pages when the query has no indexable words', async () => {
    useTempDb()
    await page('https://a.example/1', 'First', 'alpha', NOW - 2 * DAY)
    await page('https://a.example/2', 'Second', 'beta', NOW - DAY)
    const hits = await store.search({ query: '', now: NOW })
    expect(hits.map((hit) => hit.title)).toEqual(['Second', 'First'])
  })

  it('matches no pages when the site filter cannot be read', async () => {
    useTempDb()
    await page('https://c.example/1', 'Templates', 'templates language nothing')
    await page('https://z.example/2', 'Other', 'templates language nothing')
    for (const site of ['C example', 'https://']) {
      expect(
        await store.search({ query: 'templates', site, now: NOW }),
      ).toEqual([])
    }
    expect(
      await store.search({
        query: 'templates',
        site: 'unknown.example',
        now: NOW,
      }),
    ).toEqual([])
  })

  it('does not list recent pages for queries with no usable word', async () => {
    useTempDb()
    await page('https://new.example/', 'Unrelated newest', 'C++ templates')
    await page('https://old.example/', 'C++ templates', 'C# notes', NOW - DAY)
    for (const query of ['C++', 'C#', '猫', '🙂', 'a b']) {
      expect(await store.search({ query, now: NOW })).toEqual([])
    }
    const recent = await store.search({ query: '', now: NOW })
    expect(recent.map((hit) => hit.title)).toEqual([
      'Unrelated newest',
      'C++ templates',
    ])
  })

  it('a revisit updates the row instead of adding one, and re-indexes text', async () => {
    useTempDb()
    await page('https://a.example/p', 'Draft', 'old words', NOW - DAY)
    await page('https://a.example/p', 'Final', 'new words', NOW)
    expect(await store.countPages()).toBe(1)
    expect(await store.search({ query: 'old', now: NOW })).toEqual([])
    const [hit] = await store.search({ query: 'new', now: NOW })
    expect(hit).toMatchObject({ title: 'Final', visitCount: 2, visitedAt: NOW })
    expect(await store.touchVisit('https://a.example/p', NOW + 1)).toBe(true)
    expect(await store.touchVisit('https://a.example/none', NOW)).toBe(false)
  })
})

describe('browsing memory retention and deletion', () => {
  it('purges pages older than the retention window and hides them from search before the purge', async () => {
    useTempDb()
    await store.updateSettings({ retentionDays: 30 })
    await page('https://a.example/old', 'Old', 'archive', NOW - 31 * DAY)
    await page('https://a.example/new', 'New', 'archive', NOW - 29 * DAY)

    const visible = await store.search({ query: 'archive', now: NOW })
    expect(visible.map((hit) => hit.title)).toEqual(['New'])

    expect(await store.purgeExpired(NOW)).toBe(1)
    expect(await store.countPages()).toBe(1)
  })

  it('deletes everything, a host suffix, or one page', async () => {
    useTempDb()
    await page('https://a.example/1', 'A1', 'x words')
    await page('https://sub.a.example/2', 'A2', 'x words')
    await page('https://b.example/3', 'B3', 'x words')
    expect(await store.deleteHosts(['a.example'])).toBe(2)
    const [remaining] = await store.search({ query: 'words', now: NOW })
    expect(await store.deletePage(remaining.id)).toBe(true)
    await page('https://c.example/4', 'C4', 'x words')
    expect(await store.deleteAll()).toBe(1)
    expect(await store.search({ query: 'words', now: NOW })).toEqual([])
  })

  it('scrubs deleted page text from the database files and shrinks delete-all', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-browsing-memory-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'roo.sqlite')
    initializeDb({ dbPath })
    for (let i = 0; i < 300; i++) {
      await page(
        `https://z.example/${i}`,
        `Page ${i}`,
        `ZEBRASECRET${i} ${'filler '.repeat(400)}`,
        NOW,
      )
    }
    getDbHandle().sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const before = statSync(dbPath).size
    expect(await store.deleteAll()).toBe(300)
    expect(await store.countPages()).toBe(0)
    const files = () =>
      readdirSync(dir).filter((name) => name.startsWith('roo.sqlite'))
    for (const name of files()) {
      expect(readFileSync(join(dir, name)).includes('ZEBRASECRET')).toBe(false)
    }
    expect(statSync(dbPath).size).toBeLessThan(before)

    await page('https://after.example/', 'After', 'fresh words', NOW)
    expect(
      (await store.search({ query: 'fresh', now: NOW })).map(
        (hit) => hit.title,
      ),
    ).toEqual(['After'])
    closeDb()
    initializeDb({ dbPath })
    expect(await store.countPages()).toBe(1)
  })

  it('scrubs a single deleted page from the database file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-browsing-memory-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'roo.sqlite')
    initializeDb({ dbPath })
    await page('https://gone.example/', 'Gone', 'GONEMARKER deleted text')
    const [hit] = await store.search({ query: 'GONEMARKER', now: NOW })
    expect(hit).toBeDefined()
    expect(await store.deletePage(hit?.id ?? '')).toBe(true)
    for (const name of readdirSync(dir).filter((f) =>
      f.startsWith('roo.sqlite'),
    )) {
      expect(readFileSync(join(dir, name)).includes('GONEMARKER')).toBe(false)
    }
  })

  it('forgets pages an older version kept from sites on the list', async () => {
    useTempDb()
    await store.updateSettings({
      excludedDomains: ['gov', 'bücher.de'],
      pausedHosts: ['paused.example'],
    })
    await page('https://bücher.de/konto', 'Konto', 'x words')
    await page('https://www.bücher.de/korb', 'Korb', 'x words')
    await page('https://paused.example/1', 'Paused', 'x words')
    await page('https://a.example/1', 'A1', 'x words')

    expect(await forgetExcludedPages()).toBe(2)
    const left = await store.search({ query: 'words', now: NOW })
    expect(left.map((hit) => hit.title).sort()).toEqual(['A1', 'Paused'])
  })

  it('keeps made-up chats and settings when expired or deleted pages are scrubbed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-browsing-memory-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'roo.sqlite')
    initializeDb({ dbPath })
    const sqlite = getDbHandle().sqlite
    sqlite.exec(
      "CREATE TABLE made_up_chats (id TEXT PRIMARY KEY, body TEXT); INSERT INTO made_up_chats VALUES ('chat-1', 'keep this chat'); CREATE TABLE made_up_settings (key TEXT PRIMARY KEY, value TEXT); INSERT INTO made_up_settings VALUES ('theme', 'dark');",
    )
    await store.updateSettings({
      enabled: true,
      retentionDays: 30,
      excludedDomains: ['keep.example'],
      pausedHosts: ['paused.example'],
    })
    await page(
      'https://old.example/',
      'Old',
      'EXPIREDMARKER old text',
      NOW - 31 * DAY,
    )
    await page('https://gone.example/', 'Gone', 'DELETEDMARKER gone text', NOW)
    await page('https://kept.example/', 'Kept', 'KEEPMARKER kept text', NOW)

    expect(await store.purgeExpired(NOW)).toBe(1)
    const [gone] = await store.search({ query: 'DELETEDMARKER', now: NOW })
    expect(gone).toBeDefined()
    expect(await store.deletePage(gone?.id ?? '')).toBe(true)
    expect(
      (await store.search({ query: 'KEEPMARKER', now: NOW })).map(
        (hit) => hit.title,
      ),
    ).toEqual(['Kept'])
    expect(await store.deleteAll()).toBe(1)
    const fileState = () =>
      readdirSync(dir)
        .filter((name) => name.startsWith('roo.sqlite'))
        .map((name) => {
          const info = statSync(join(dir, name))
          return [name, info.size, info.mtimeMs]
        })
        .sort()
    await Bun.sleep(10)
    const beforeEmptyDelete = fileState()
    expect(await store.deleteAll()).toBe(0)
    expect(fileState()).toEqual(beforeEmptyDelete)

    expect(
      sqlite.query('SELECT id, body FROM made_up_chats ORDER BY id').all(),
    ).toEqual([{ id: 'chat-1', body: 'keep this chat' }])
    expect(
      sqlite
        .query('SELECT value FROM made_up_settings WHERE key = ?')
        .get('theme'),
    ).toEqual({ value: 'dark' })
    expect(await store.getSettings()).toMatchObject({
      enabled: true,
      retentionDays: 30,
      excludedDomains: ['keep.example'],
      pausedHosts: ['paused.example'],
    })
    expect(await store.countPages()).toBe(0)
    for (const name of readdirSync(dir).filter((entry) =>
      entry.startsWith('roo.sqlite'),
    )) {
      const bytes = readFileSync(join(dir, name))
      expect(bytes.includes('EXPIREDMARKER')).toBe(false)
      expect(bytes.includes('DELETEDMARKER')).toBe(false)
      expect(bytes.includes('KEEPMARKER')).toBe(false)
    }
  })
})

describe('parseMarkedSnippet', () => {
  it('highlights the match when the page text has line breaks', () => {
    const { snippet, highlights } = parseMarkedSnippet(
      '\n# Prices\n\nToday\n\nthe \u0001laptop\u0002 costs less',
    )
    expect(snippet).toBe('# Prices Today the laptop costs less')
    expect(highlights.map(([from, to]) => snippet.slice(from, to))).toEqual([
      'laptop',
    ])
  })

  it('turns FTS markers into ranges', () => {
    expect(parseMarkedSnippet('…the \u0001cat\u0002 sat')).toEqual({
      snippet: '…the cat sat',
      highlights: [[5, 8]],
    })
  })
})

describe('BrowsingMemoryCapturer', () => {
  function fakeReader(result: TabReadResult): TabReader & { reads: number } {
    const reader = {
      reads: 0,
      async read() {
        reader.reads++
        return result
      },
    }
    return reader
  }

  function capturer(
    reader: TabReader,
    isAgentOpened?: (tabId: number) => boolean,
  ) {
    const outcomes: CaptureOutcome[] = []
    let resolveNext: (() => void) | null = null
    const instance = new BrowsingMemoryCapturer({
      store,
      reader,
      wait: async () => {},
      now: () => NOW,
      ...(isAgentOpened && { isAgentOpened }),
      onOutcome: (_request, outcome) => {
        outcomes.push(outcome)
        resolveNext?.()
      },
    })
    const nextOutcome = () =>
      new Promise<void>((resolve) => {
        resolveNext = resolve
      })
    return { instance, outcomes, nextOutcome }
  }

  const article: TabReadResult = {
    kind: 'read',
    url: 'https://example.com/a',
    title: 'Tidepools',
    markdown: 'Anemones and sea stars live in tidepools.',
  }

  it('does nothing while browsing memory is off', async () => {
    useTempDb()
    await store.updateSettings({ enabled: false })
    const reader = fakeReader(article)
    const { instance } = capturer(reader)
    expect(
      await instance.submit({ tabId: 1, url: 'https://example.com/a' }),
    ).toEqual({ status: 'skipped', reason: 'disabled' })
    expect(reader.reads).toBe(0)
  })

  it('purges expired pages even while browsing memory is off', async () => {
    useTempDb()
    await store.updateSettings({ enabled: false, retentionDays: 90 })
    await page('https://old.example/', 'Old', 'words', NOW - 200 * DAY)
    const { instance } = capturer(fakeReader(article))
    expect(
      await instance.submit({ tabId: 1, url: 'https://example.com/a' }),
    ).toEqual({ status: 'skipped', reason: 'disabled' })
    expect(await store.countPages()).toBe(0)
  })

  it('indexes a page after it settles, then only bumps the visit on a quick reload', async () => {
    useTempDb()
    await store.updateSettings({ enabled: true })
    const reader = fakeReader(article)
    const { instance, outcomes, nextOutcome } = capturer(reader)

    const done = nextOutcome()
    expect(
      await instance.submit({ tabId: 1, url: 'https://example.com/a#x' }),
    ).toEqual({ status: 'queued' })
    await done
    expect(outcomes).toEqual([
      { status: 'indexed', url: 'https://example.com/a' },
    ])
    const [hit] = await store.search({ query: 'anemones', now: NOW })
    expect(hit).toMatchObject({ title: 'Tidepools', host: 'example.com' })

    expect(
      await instance.submit({ tabId: 1, url: 'https://example.com/a' }),
    ).toEqual({ status: 'refreshed' })
    expect(reader.reads).toBe(1)
  })

  it('does not remember a page only an agent opened', async () => {
    useTempDb()
    await store.updateSettings({ enabled: true })
    const reader = fakeReader(article)
    const { instance } = capturer(reader, (tabId) => tabId === 9)
    expect(
      await instance.submit({ tabId: 9, url: 'https://example.com/a' }),
    ).toEqual({ status: 'skipped', reason: 'agent-opened' })
    expect(reader.reads).toBe(0)
    expect(await store.countPages()).toBe(0)
  })

  it('never reads excluded or paused sites', async () => {
    useTempDb()
    await store.updateSettings({ enabled: true, pausedHosts: ['news.example'] })
    const reader = fakeReader(article)
    const { instance } = capturer(reader)
    expect(
      await instance.submit({ tabId: 1, url: 'https://www.irs.gov/' }),
    ).toEqual({ status: 'skipped', reason: 'excluded-domain' })
    expect(
      await instance.submit({ tabId: 1, url: 'https://news.example/a' }),
    ).toEqual({ status: 'skipped', reason: 'paused-site' })
    expect(reader.reads).toBe(0)
  })

  /** Reader that lets a test act between the read starting and finishing. */
  function readerDuring(act: () => Promise<void>): TabReader {
    return {
      async read() {
        await act()
        return article
      },
    }
  }

  it('saves nothing when memory is turned off or the site paused mid-read', async () => {
    useTempDb()
    for (const patch of [
      { enabled: false },
      { enabled: true, pausedHosts: ['example.com'] },
      { enabled: true, pausedHosts: [], excludedDomains: ['example.com'] },
    ]) {
      await store.updateSettings({
        enabled: true,
        pausedHosts: [],
        excludedDomains: [],
      })
      const { instance, nextOutcome } = capturer(
        readerDuring(async () => {
          await store.updateSettings(patch)
        }),
      )
      const done = nextOutcome()
      await instance.submit({ tabId: 1, url: 'https://example.com/a' })
      await done
      expect(await store.countPages()).toBe(0)
    }
  })

  it('"delete everything" also drops a page still being read', async () => {
    useTempDb()
    const { instance, nextOutcome } = capturer(
      readerDuring(async () => {
        instance.reset()
        await store.deleteAll()
      }),
    )
    const done = nextOutcome()
    await instance.submit({ tabId: 1, url: 'https://example.com/a' })
    await done
    expect(await store.countPages()).toBe(0)
  })

  it('remembers a page again when it was deleted and then revisited', async () => {
    useTempDb()
    const { instance, nextOutcome } = capturer(fakeReader(article))
    const first = nextOutcome()
    await instance.submit({ tabId: 1, url: 'https://example.com/a' })
    await first
    const [hit] = await store.search({ query: 'anemones', now: NOW })
    await store.deletePage(hit.id)

    const second = nextOutcome()
    expect(
      await instance.submit({ tabId: 1, url: 'https://example.com/a' }),
    ).toEqual({ status: 'queued' })
    await second
    expect(await store.countPages()).toBe(1)
  })

  it('drops a previously indexed page that now shows a password field', async () => {
    useTempDb()
    await store.updateSettings({ enabled: true })
    await page('https://example.com/account', 'Account', 'balance overview')
    const { instance, outcomes, nextOutcome } = capturer(
      fakeReader({ kind: 'sensitive', reason: 'password-field' }),
    )
    const done = nextOutcome()
    await instance.submit({ tabId: 2, url: 'https://example.com/account' })
    await done
    expect(outcomes).toEqual([{ status: 'skipped', reason: 'password-field' }])
    expect(await store.countPages()).toBe(0)
  })

  it('lets a newer load of the same tab supersede an unsettled one', async () => {
    useTempDb()
    await store.updateSettings({ enabled: true })
    const reader = fakeReader(article)
    const outcomes: CaptureOutcome[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let settled = 0
    const instance = new BrowsingMemoryCapturer({
      store,
      reader,
      wait: () => gate,
      now: () => NOW,
      onOutcome: (_request, outcome) => {
        outcomes.push(outcome)
        settled++
      },
    })
    await instance.submit({ tabId: 3, url: 'https://example.com/first' })
    await instance.submit({ tabId: 3, url: 'https://example.com/a' })
    release()
    while (settled < 2) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(outcomes).toContainEqual({ status: 'superseded' })
    expect(outcomes).toContainEqual({
      status: 'indexed',
      url: 'https://example.com/a',
    })
    expect(reader.reads).toBe(1)
  })
})
