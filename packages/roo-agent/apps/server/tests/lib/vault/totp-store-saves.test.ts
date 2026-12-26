import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  fileKeyProvider,
  SecretVault,
} from '../../../src/lib/vault/secret-vault'
import { TotpStore } from '../../../src/lib/vault/totp-store'

const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const ADD_KEYS = resolve(import.meta.dir, '../../__fixtures__/add-totp-keys.ts')

let dir: string
let path: string
const children: ReturnType<typeof Bun.spawn>[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-totp-saves-'))
  path = join(dir, 'totp.json')
})

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL')
    await child.exited
  }
  rmSync(dir, { recursive: true, force: true })
})

/** A store as another open Roo has it: same folder, nothing shared. */
const openStore = (lockWaitMs?: number) =>
  new TotpStore(
    dir,
    new SecretVault(fileKeyProvider(dir)),
    Date.now,
    lockWaitMs,
  )

const sites = (store: TotpStore) =>
  store
    .settings()
    .entries.map((entry) => entry.site)
    .sort()

const setAside = () =>
  readdirSync(dir).filter((name) => name.startsWith('totp.json.corrupt-'))

describe('saving two-factor keys', () => {
  it('keeps every key added at the same moment', async () => {
    const store = openStore()
    const names = Array.from({ length: 10 }, (_, i) => `site${i}.test`)
    await Promise.all(names.map((site) => store.add({ site, key: KEY })))
    expect(sites(openStore())).toEqual(names)
  })

  it('keeps a key added while a code is being filled in', async () => {
    const store = openStore()
    const { id } = await store.add({ site: 'first.test', key: KEY })
    await Promise.all([
      store.currentCode(id),
      store.add({ site: 'second.test', key: KEY }),
      store.currentCode(id),
    ])
    expect(sites(openStore())).toEqual(['first.test', 'second.test'])
    expect(openStore().settings().entries[0]?.lastUsedAt).toBeGreaterThan(0)
  })

  it('keeps the keys of another Roo on the same folder', async () => {
    const [one, two] = [openStore(), openStore()]
    await one.add({ site: 'one.test', key: KEY })
    expect(sites(two)).toEqual(['one.test'])
    const { id } = await two.add({ site: 'two.test', key: KEY })
    await one.setEnabled(true)
    expect(sites(one)).toEqual(['one.test', 'two.test'])
    expect(two.isEnabled()).toBe(true)
    // A key one Roo removed does not come back from the other.
    await one.remove(id)
    await two.setEnabled(false)
    expect(sites(openStore())).toEqual(['one.test'])
  })

  it('keeps and can open every key other Roos add at once', async () => {
    const names = ['a', 'b', 'c']
    const running = names.map((name) => {
      const child = Bun.spawn([process.execPath, ADD_KEYS, dir, name, '5'], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
        windowsHide: true,
      })
      children.push(child)
      return child
    })
    for (const child of running) await child.stdout.getReader().read()
    for (const child of running) {
      child.stdin.write('go\n')
      child.stdin.end()
    }
    expect(await Promise.all(running.map((child) => child.exited))).toEqual([
      0, 0, 0,
    ])
    const store = openStore()
    expect(sites(store)).toEqual(
      names.flatMap((name) => [0, 1, 2, 3, 4].map((i) => `${name}${i}.test`)),
    )
    for (const { id } of store.settings().entries) {
      expect((await store.currentCode(id)).code).toMatch(/^\d{6}$/)
    }
  }, 30_000)

  it('sets a file it cannot use aside, whatever is wrong with it', async () => {
    const damaged = [
      '',
      '\0\0\0\0',
      '{"enabled": true, "entr',
      '{"enabled": true}',
      '{"enabled": true, "entries": {"0": "fake"}}',
      '[]',
      'null',
      '"fake"',
    ]
    for (const text of damaged) {
      writeFileSync(path, text)
      const store = openStore()
      expect(store.isEnabled()).toBe(false)
      await store.add({ site: 'new.test', key: KEY })
      expect(sites(openStore())).toEqual(['new.test'])
    }
    expect(
      setAside()
        .map((name) => readFileSync(join(dir, name), 'utf8'))
        .sort(),
    ).toEqual([...damaged].sort())
  })

  it('keeps an entry it does not understand', async () => {
    const store = openStore()
    await store.add({ site: 'good.test', key: KEY })
    const file = JSON.parse(readFileSync(path, 'utf8'))
    const odd = [null, { id: 'x', kind: 'from a newer Roo' }]
    writeFileSync(
      path,
      JSON.stringify({ ...file, entries: [...file.entries, ...odd] }),
    )
    expect(sites(openStore())).toEqual(['good.test'])
    expect(openStore().entriesFor('good.test')).toHaveLength(1)
    await openStore().add({ site: 'later.test', key: KEY })
    expect(sites(openStore())).toEqual(['good.test', 'later.test'])
    expect(JSON.parse(readFileSync(path, 'utf8')).entries).toEqual(
      expect.arrayContaining(odd),
    )
  })

  it('refuses to save when it cannot read the saved keys', async () => {
    // A folder in its place gives the error a held file gives on Windows.
    mkdirSync(path)
    const store = openStore()
    expect(store.isEnabled()).toBe(false)
    await expect(store.setEnabled(true)).rejects.toThrow('could not be read')
    await expect(store.add({ site: 'new.test', key: KEY })).rejects.toThrow(
      'could not be read',
    )
    expect(setAside()).toEqual([])
  })

  it('refuses to save while another Roo is saving, and still gives codes', async () => {
    const store = openStore(50)
    const { id } = await store.add({ site: 'first.test', key: KEY })
    const before = readFileSync(path, 'utf8')
    const other = new Database(`${path}.lock`)
    other.run('BEGIN IMMEDIATE')
    await expect(store.add({ site: 'new.test', key: KEY })).rejects.toThrow(
      'Nothing was changed',
    )
    expect((await store.currentCode(id)).code).toMatch(/^\d{6}$/)
    expect(readFileSync(path, 'utf8')).toBe(before)
    other.close()
    await store.add({ site: 'new.test', key: KEY })
    expect(sites(store)).toEqual(['first.test', 'new.test'])
  })

  it('is not blocked by a Roo that crashed during a save', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `const { Database } = require('bun:sqlite')
         const db = new Database(process.env.LOCK)
         db.run('BEGIN IMMEDIATE')
         console.log('saving')
         setInterval(() => {}, 1000)`,
      ],
      {
        env: { ...process.env, LOCK: `${path}.lock` },
        stdout: 'pipe',
        windowsHide: true,
      },
    )
    children.push(child)
    await child.stdout.getReader().read()
    const store = openStore(50)
    await expect(store.setEnabled(true)).rejects.toThrow('Nothing was changed')
    child.kill('SIGKILL')
    await child.exited
    expect(existsSync(`${path}.lock`)).toBe(true)
    expect((await store.setEnabled(true)).enabled).toBe(true)
  })
})
