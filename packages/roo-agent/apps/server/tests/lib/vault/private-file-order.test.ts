import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KlavisApiKeyStore } from '../../../src/api/services/klavis/api-key-store'
import { FileConnectedAppsStore } from '../../../src/api/services/klavis/connected-apps-store'
import { SiteApiStore } from '../../../src/lib/site-api/site-api-store'
import {
  filesInUse,
  removePrivateFile,
  SecretVault,
  writePrivateFile,
} from '../../../src/lib/vault/secret-vault'
import { StorageStateStore } from '../../../src/lib/vault/storage-state'

/** Takes far longer to write than the few bytes saved after it. */
const SLOW = Buffer.alloc(48 * 1024 * 1024, 'x')
const onWindows = process.platform === 'win32'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-file-order-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('saves and removals of one private file', () => {
  it('keep the newer value when the older save is slower', async () => {
    const path = join(dir, 'state.json')
    await Promise.all([
      writePrivateFile(path, SLOW),
      writePrivateFile(path, 'newer'),
    ])
    expect(readFileSync(path).length).toBe('newer'.length)
    expect(readdirSync(dir)).toEqual(['state.json'])
  })

  it('keep the file removed when an older save is slower', async () => {
    const path = join(dir, 'state.json')
    await Promise.all([writePrivateFile(path, SLOW), removePrivateFile(path)])
    expect(readdirSync(dir)).toEqual([])
  })

  it('keep a file saved again after it was removed', async () => {
    const path = join(dir, 'state.json')
    await Promise.all([
      writePrivateFile(path, SLOW),
      removePrivateFile(path),
      writePrivateFile(path, 'again'),
    ])
    expect(readFileSync(path, 'utf8')).toBe('again')
  })

  it('go on after one that failed, which still tells its caller', async () => {
    const path = join(dir, 'state.json')
    const results = await Promise.allSettled([
      writePrivateFile(path, SLOW),
      writePrivateFile(path, 1 as unknown as string),
      writePrivateFile(path, 'good'),
    ])
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
    ])
    expect(readFileSync(path).length).toBe('good'.length)
  })

  it('do not hold up another file', async () => {
    const done: string[] = []
    await Promise.all([
      writePrivateFile(join(dir, 'a.json'), SLOW).then(() => done.push('a')),
      writePrivateFile(join(dir, 'b.json'), 'small').then(() => done.push('b')),
    ])
    expect(done).toEqual(['b', 'a'])
  })

  it('know the file by its full path', async () => {
    mkdirSync(join(dir, 'sub'))
    await Promise.all([
      writePrivateFile(join(dir, 'state.json'), SLOW),
      writePrivateFile(`${dir}/sub/../state.json`, 'newer'),
    ])
    expect(readFileSync(join(dir, 'state.json')).length).toBe('newer'.length)
  })

  it.skipIf(!onWindows)('know the file in upper and lower case', async () => {
    const path = join(dir, 'state.json')
    await Promise.all([
      writePrivateFile(path, SLOW),
      writePrivateFile(path.toUpperCase(), 'newer'),
    ])
    expect(readFileSync(path).length).toBe('newer'.length)
  })

  // The first save waits longer and longer for the program that has the file
  // open, so it can still be waiting when that program is done.
  it.skipIf(!onWindows)(
    'stay in order after another program had the file open',
    async () => {
      const saved = join(dir, 'saved.json')
      const removed = join(dir, 'removed.json')
      await writePrivateFile(saved, 'first')
      await writePrivateFile(removed, 'first')
      const open = [openSync(saved, 'r'), openSync(removed, 'r')]
      const older = [
        writePrivateFile(saved, 'older'),
        writePrivateFile(removed, 'older'),
      ]
      await Bun.sleep(450)
      for (const file of open) closeSync(file)
      await Promise.all([
        ...older,
        writePrivateFile(saved, 'newer'),
        removePrivateFile(removed),
      ])
      expect(readFileSync(saved, 'utf8')).toBe('newer')
      expect(existsSync(removed)).toBe(false)
    },
  )

  it('leave nothing in memory once they are done', async () => {
    const path = join(dir, 'state.json')
    const work = [
      writePrivateFile(path, 'one'),
      writePrivateFile(path, 1 as unknown as string).catch(() => {}),
      removePrivateFile(path),
      writePrivateFile(join(dir, 'other.json'), 'two'),
    ]
    expect(filesInUse()).toBe(2)
    await Promise.all(work)
    expect(filesInUse()).toBe(0)
  })
})

describe('what the user removes stays removed after a slow save', () => {
  it('the Klavis key', async () => {
    const store = new KlavisApiKeyStore({ dataDir: () => dir, env: {} })
    const path = join(dir, 'klavis-api-key')
    await Promise.all([writePrivateFile(path, SLOW), store.clear()])
    expect(existsSync(path)).toBe(false)
  })

  it('the last connected app', async () => {
    const store = new FileConnectedAppsStore({ dataDir: () => dir })
    const path = join(dir, 'klavis-connected-apps.json')
    await Promise.all([writePrivateFile(path, SLOW), store.write([])])
    expect(existsSync(path)).toBe(false)
  })

  it('the last API of a site', async () => {
    const store = new SiteApiStore(dir)
    await store.save('example.com', {
      name: 'list_items',
      description: 'Lists items',
      method: 'GET',
      urlTemplate: 'https://example.com/api/items',
      params: [],
      hasBody: false,
    })
    const path = join(dir, 'example.com.json')
    await Promise.all([
      writePrivateFile(path, SLOW),
      store.remove('example.com', 'list_items'),
    ])
    expect(existsSync(path)).toBe(false)
  })

  it('a saved browser session', async () => {
    const vault = new SecretVault({ getKey: async () => Buffer.alloc(32, 7) })
    const store = new StorageStateStore(dir, vault)
    const { id } = await store.save('test', {
      version: 1,
      url: 'https://example.com/',
      origin: 'https://example.com',
      cookies: [],
      localStorage: [],
      sessionStorage: [],
    })
    const path = join(dir, 'storage-states', `${id}.json`)
    // `remove` reads the record first, so the slow save must keep it readable.
    const slow = Buffer.concat([
      readFileSync(path),
      Buffer.alloc(SLOW.length, ' '),
    ])
    const saving = writePrivateFile(path, slow)
    expect(await store.remove(id)).toBe(true)
    await saving
    expect(existsSync(path)).toBe(false)
  })
})
