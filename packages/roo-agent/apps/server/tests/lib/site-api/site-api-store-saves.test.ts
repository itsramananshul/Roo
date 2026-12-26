import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SiteApiStore } from '../../../src/lib/site-api/site-api-store'

const SITE = 'example.com'

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-site-api-saves-'))
  path = join(dir, `${SITE}.json`)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const adapter = (name: string) => ({
  name,
  method: 'GET' as const,
  urlTemplate: `https://${SITE}/api/${name}`,
  params: [],
  hasBody: false,
})

const names = (store: SiteApiStore) =>
  store
    .adapters(SITE)
    .map(({ name }) => name)
    .sort()

describe('saving site APIs', () => {
  it('keeps every one saved at the same moment, also by two Roos', async () => {
    const [one, two] = [new SiteApiStore(dir), new SiteApiStore(dir)]
    await Promise.all([
      one.save(SITE, adapter('a')),
      one.save(SITE, adapter('b')),
      two.save(SITE, adapter('c')),
      two.save(SITE, adapter('d')),
    ])
    expect(names(new SiteApiStore(dir))).toEqual(['a', 'b', 'c', 'd'])
  })

  it('keeps one saved while another is used or removed', async () => {
    const store = new SiteApiStore(dir)
    await store.save(SITE, adapter('a'))
    await store.save(SITE, adapter('b'))
    const [removed] = await Promise.all([
      store.remove(SITE, 'a'),
      store.markUsed(SITE, 'b'),
      store.save(SITE, adapter('c')),
    ])
    expect(removed).toBe(true)
    expect(names(store)).toEqual(['b', 'c'])
    expect(store.find(SITE, 'b')?.lastUsedAt).toBeGreaterThan(0)
  })

  it('sets a damaged file aside instead of replacing it', async () => {
    const damaged = ['', '\0\0\0', '{"site":"exa', '{"site":"x"}', '[]', 'null']
    for (const text of damaged) {
      writeFileSync(path, text)
      const store = new SiteApiStore(dir)
      await store.save(SITE, adapter('a'))
      expect(names(store)).toEqual(['a'])
    }
    const aside = readdirSync(dir).filter((name) => name.includes('.corrupt-'))
    expect(
      aside.map((name) => readFileSync(join(dir, name), 'utf8')).sort(),
    ).toEqual([...damaged].sort())
    expect(new SiteApiStore(dir).all()).toHaveLength(1)
  })

  it('refuses to save when the saved ones cannot be read', async () => {
    // A folder in its place gives the error a held file gives on Windows.
    mkdirSync(path)
    await expect(
      new SiteApiStore(dir).save(SITE, adapter('a')),
    ).rejects.toThrow('could not be read')
  })
})
