import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbMemoryStore } from '../../../src/lib/memory/memory-store'
import {
  dbPlaybookStore,
  nameSimilarity,
  PlaybookConflictError,
  PlaybookDomainError,
} from '../../../src/lib/playbooks/playbook-store'
import {
  hostCandidates,
  normalizeDomain,
} from '../../../src/lib/playbooks/site-domain'

describe('site domains', () => {
  test('normalizes hosts typed in different ways', () => {
    expect(normalizeDomain('GitHub.com')).toBe('github.com')
    expect(normalizeDomain('https://www.github.com/pulls?q=1')).toBe(
      'github.com',
    )
    expect(normalizeDomain('*.example.co.uk')).toBe('example.co.uk')
    expect(normalizeDomain('https://*.github.com')).toBe('github.com')
    expect(normalizeDomain('*.github.com')).toBe('github.com')
    expect(normalizeDomain('localhost:3000')).toBe('localhost')
    expect(normalizeDomain('münchen.de')).toBe('xn--mnchen-3ya.de')
    expect(normalizeDomain('https://münchen.de')).toBe('xn--mnchen-3ya.de')
    expect(normalizeDomain('https://münchen.de/x')).toBe('xn--mnchen-3ya.de')
    expect(normalizeDomain('*.bücher.de')).toBe('xn--bcher-kva.de')
    expect(normalizeDomain('my_site.example.com')).toBe('my_site.example.com')
    expect(normalizeDomain('not a host')).toBeNull()
    expect(normalizeDomain('')).toBeNull()
  })

  test('lists the host and its parent domains, most specific first', () => {
    expect(hostCandidates('https://docs.github.com/en')).toEqual([
      'docs.github.com',
      'github.com',
    ])
    expect(hostCandidates('chrome://settings')).toEqual([])
    expect(hostCandidates('not a url')).toEqual([])
  })
})

describe('nameSimilarity', () => {
  test('prefers containment and shared words', () => {
    expect(nameSimilarity('expense', 'Weekly expense report')).toBeGreaterThan(
      0.6,
    )
    expect(nameSimilarity('report expenses', 'Weekly expense report')).toBe(
      (1 + 0.75) / 3,
    )
    expect(nameSimilarity('book flight', 'Weekly expense report')).toBe(0)
  })
})

describe('playbook store', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) =>
        rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
    )
    tempDirs.length = 0
  })

  function useTempDb() {
    const dir = mkdtempSync(join(tmpdir(), 'roo-playbook-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
    return dbPlaybookStore
  }

  test('creates, updates, lists and deletes', async () => {
    const store = useTempDb()
    const created = await store.create({
      name: 'Weekly expense report',
      description: 'File receipts',
      steps: '1. Open the expenses page',
      sourceConversationId: 'c-1',
    })
    expect(created.kind).toBe('skill')
    expect(created.domain).toBeNull()
    expect(created.useCount).toBe(0)

    const updated = await store.update(created.id, { steps: '1. New step' })
    expect(updated?.steps).toBe('1. New step')
    expect(updated?.name).toBe('Weekly expense report')

    expect(await store.list({ kind: 'skill' })).toHaveLength(1)
    expect(await store.list({ kind: 'site' })).toHaveLength(0)
    expect(await store.delete(created.id)).toBe(true)
    expect(await store.get(created.id)).toBeNull()
    expect(await store.delete(created.id)).toBe(false)
  })

  test('names are unique per kind, case-insensitively', async () => {
    const store = useTempDb()
    await store.create({ name: 'Expenses', steps: '1.' })
    await expect(
      store.create({ name: 'expenses', steps: '1.' }),
    ).rejects.toThrow(PlaybookConflictError)
    expect(await store.uniqueName('EXPENSES', 'skill')).toBe('EXPENSES (2)')
    // The same name is fine for a site playbook.
    await store.create({
      name: 'Expenses',
      kind: 'site',
      domain: 'expenses.example.com',
      steps: '1.',
    })
  })

  test('site playbooks need a domain and store it normalized', async () => {
    const store = useTempDb()
    await expect(
      store.create({ name: 'Rules', kind: 'site', steps: '1.' }),
    ).rejects.toThrow(PlaybookDomainError)
    const site = await store.create({
      name: 'GitHub',
      kind: 'site',
      domain: 'https://www.GitHub.com/',
      steps: '1. Use the Files tab',
    })
    expect(site.domain).toBe('github.com')
  })

  test('finds by name exactly, then fuzzily', async () => {
    const store = useTempDb()
    const report = await store.create({
      name: 'Weekly expense report',
      steps: '1.',
    })
    await store.create({ name: 'Book a flight', steps: '1.' })

    expect(await store.findByName('weekly EXPENSE report')).toEqual({
      playbook: report,
      match: 'exact',
    })
    const fuzzy = await store.findByName('expense report')
    expect(fuzzy?.match).toBe('fuzzy')
    expect(fuzzy?.playbook.id).toBe(report.id)
    expect(await store.findByName('order groceries')).toBeNull()
  })

  test('site entries match the host and parent domains only', async () => {
    const store = useTempDb()
    await store.create({
      name: 'GitHub general',
      kind: 'site',
      domain: 'github.com',
      steps: '1.',
    })
    await store.create({
      name: 'GitHub docs',
      kind: 'site',
      domain: 'docs.github.com',
      steps: '1.',
    })
    await store.create({
      name: 'Other',
      kind: 'site',
      domain: 'gitlab.com',
      steps: '1.',
    })
    await store.create({ name: 'A skill', steps: '1.', domain: 'github.com' })

    const docs = await store.siteEntriesForUrl('https://docs.github.com/en/x')
    expect(docs.map((p) => p.name)).toEqual(['GitHub docs', 'GitHub general'])
    const www = await store.siteEntriesForUrl('https://www.github.com/')
    expect(www.map((p) => p.name)).toEqual(['GitHub general'])
    expect(await store.siteEntriesForUrl('https://notgithub.com/')).toEqual([])
    expect(await store.siteEntriesForUrl('about:blank')).toEqual([])
  })

  test('recordUse counts uses', async () => {
    const store = useTempDb()
    const created = await store.create({ name: 'Task', steps: '1.' })
    await store.recordUse(created.id)
    await store.recordUse(created.id)
    const after = await store.get(created.id)
    expect(after?.useCount).toBe(2)
    expect(after?.lastUsedAt).toBeNumber()
  })

  test('site_rule notes are retrieved only on their domain', async () => {
    useTempDb()
    const rule = await dbMemoryStore.addNote({
      text: 'Open pull requests in the Files tab first',
      kind: 'site_rule',
      scope: 'GitHub.com',
      pinned: true,
    })
    expect(rule.scope).toBe('github.com')
    await dbMemoryStore.addNote({ text: 'Prefers pull requests small' })

    const elsewhere = await dbMemoryStore.retrieve('c-1', 'pull requests', {
      url: 'https://gitlab.com/x',
    })
    expect(elsewhere.notes.map((n) => n.text)).toEqual([
      'Prefers pull requests small',
    ])
    expect(elsewhere.site).toBeUndefined()
    expect(elsewhere.activeDomain).toBe('gitlab.com')

    const onSite = await dbMemoryStore.retrieve('c-1', 'anything', {
      url: 'https://gist.github.com/x',
    })
    expect(onSite.site?.domain).toBe('gist.github.com')
    expect(onSite.site?.rules.map((n) => n.id)).toEqual([rule.id])
    expect(onSite.notes.some((n) => n.kind === 'site_rule')).toBe(false)

    // The inspector still finds site rules by search and by kind.
    expect(
      (await dbMemoryStore.listNotes({ query: 'files tab' })).map((n) => n.id),
    ).toEqual([rule.id])
    expect(
      (await dbMemoryStore.listNotes({ kind: 'site_rule' })).map((n) => n.id),
    ).toEqual([rule.id])
  })

  test('the memory store refuses secrets', async () => {
    useTempDb()
    await expect(
      dbMemoryStore.addNote({ text: 'my password is hunter2!' }),
    ).rejects.toThrow('looks like a password')
    const note = await dbMemoryStore.addNote({ text: 'Likes tea' })
    await expect(
      dbMemoryStore.updateNote(note.id, { text: 'OTP 123456' }),
    ).rejects.toThrow('one-time')
    expect((await dbMemoryStore.getNote(note.id))?.text).toBe('Likes tea')
  })
})
