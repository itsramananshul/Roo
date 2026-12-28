import { afterEach, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Cookie } from '@roo/cdp-protocol/domains/network'
import {
  fileKeyProvider,
  SecretVault,
  STORAGE_STATES_ASIDE_PREFIX,
} from '../../../src/lib/vault/secret-vault'
import {
  cookieToParam,
  STORAGE_STATE_LIMITS,
  type StorageStatePayload,
  StorageStateStore,
  storageRestoreScript,
} from '../../../src/lib/vault/storage-state'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const cookie: Cookie = {
  name: 'sid',
  value: 'secret-session-value',
  domain: '.example.com',
  path: '/',
  expires: 1_900_000_000,
  size: 20,
  httpOnly: true,
  secure: true,
  session: false,
  sameSite: 'Lax',
  priority: 'Medium',
  sourceScheme: 'Secure',
  sourcePort: 443,
}

const payload: StorageStatePayload = {
  version: 1,
  url: 'https://app.example.com/home',
  origin: 'https://app.example.com',
  cookies: [cookie],
  localStorage: [['token', 'local-secret']],
  sessionStorage: [['tab', 'session-secret']],
}

function newStore() {
  const dir = mkdtempSync(join(tmpdir(), 'roo-storage-state-'))
  dirs.push(dir)
  return {
    dir,
    store: new StorageStateStore(
      dir,
      new SecretVault(fileKeyProvider(dir)),
      () => 42,
    ),
  }
}

describe('StorageStateStore', () => {
  it('saves encrypted and lists only counts', async () => {
    const { dir, store } = newStore()
    const saved = await store.save('Example login', payload)
    expect(saved).toMatchObject({
      name: 'Example login',
      origin: 'https://app.example.com',
      cookieCount: 1,
      localStorageCount: 1,
      sessionStorageCount: 1,
      createdAt: 42,
    })
    const files = readdirSync(join(dir, 'storage-states'))
    expect(files).toEqual([`${saved.id}.json`])
    const raw = readFileSync(
      join(dir, 'storage-states', files[0] ?? ''),
      'utf8',
    )
    for (const secret of [
      'secret-session-value',
      'local-secret',
      'session-secret',
    ]) {
      expect(raw).not.toContain(secret)
      expect(JSON.stringify(await store.list())).not.toContain(secret)
    }
    expect((await store.load(saved.id)).payload).toEqual(payload)
  })

  it('keeps the saved page address inside the sealed data only', async () => {
    const { dir, store } = newStore()
    const secretUrl = 'https://a.com/cb#access_token=FAKE-TOKEN'
    const saved = await store.save('Login', {
      ...payload,
      url: secretUrl,
      origin: 'https://a.com',
    })
    expect(saved).not.toHaveProperty('url')
    const path = join(dir, 'storage-states', `${saved.id}.json`)
    expect(readFileSync(path, 'utf8')).not.toContain('FAKE-TOKEN')
    expect(JSON.stringify(await store.list())).not.toContain('FAKE-TOKEN')
    expect(JSON.stringify(saved)).not.toContain('FAKE-TOKEN')
    const loaded = await store.load(saved.id)
    expect(loaded.info).not.toHaveProperty('url')
    expect(loaded.payload.url).toBe(secretUrl)
    // A record saved by an older version still keeps its address out of lists.
    const record = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...record, url: secretUrl }))
    expect(JSON.stringify(await store.list())).not.toContain('FAKE-TOKEN')
    expect(readFileSync(path, 'utf8')).not.toContain('FAKE-TOKEN')
    expect((await store.load(saved.id)).payload.url).toBe(secretUrl)
  })

  it('does not count sessions that nothing can open any more', async () => {
    const { dir, store } = newStore()
    const saved = await store.save('first', payload)
    const folder = join(dir, 'storage-states')
    const record = readFileSync(join(folder, `${saved.id}.json`), 'utf8')
    for (let i = 1; i < STORAGE_STATE_LIMITS.MAX_STATES; i++) {
      const id = randomUUID()
      writeFileSync(
        join(folder, `${id}.json`),
        JSON.stringify({ ...JSON.parse(record), id }),
      )
    }
    await expect(store.save('one too many', payload)).rejects.toThrow(
      'delete some first',
    )
    // With the key gone none of them is shown, so none could be deleted.
    rmSync(join(dir, 'vault.key'))
    const later = new StorageStateStore(
      dir,
      new SecretVault(fileKeyProvider(dir)),
    )
    expect(await later.usableList()).toEqual([])
    const next = await later.save('next', payload)
    expect(await later.usableList()).toEqual([next])
    // The old ones are set aside, not deleted.
    const aside = readdirSync(dir).find((name) =>
      name.startsWith(STORAGE_STATES_ASIDE_PREFIX),
    )
    expect(readdirSync(join(dir, aside ?? ''))).toHaveLength(
      STORAGE_STATE_LIMITS.MAX_STATES,
    )
  })

  it('says why it cannot save while the key cannot be read', async () => {
    const { dir } = newStore()
    const unreadable = {
      getKey: async () => {
        throw new Error('The key could not be read.')
      },
      problem: async () => ({
        reason: 'missing' as const,
        message: 'The key is missing.',
      }),
    }
    const store = new StorageStateStore(dir, new SecretVault(unreadable))
    await expect(store.save('next', payload)).rejects.toThrow(
      'The key could not be read.',
    )
  })

  it('removes states and rejects ids that are not ours', async () => {
    const { store } = newStore()
    const saved = await store.save('', payload)
    expect(saved.name).toBe('https://app.example.com')
    expect(await store.remove('../../etc/passwd')).toBe(false)
    expect(await store.remove(saved.id)).toBe(true)
    expect(await store.list()).toEqual([])
  })
})

describe('restore helpers', () => {
  it('maps cookies to settable params', () => {
    expect(cookieToParam(cookie)).toEqual({
      name: 'sid',
      value: 'secret-session-value',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      expires: 1_900_000_000,
      priority: 'Medium',
      sourceScheme: 'Secure',
      sourcePort: 443,
    })
    expect(
      cookieToParam({ ...cookie, session: true, expires: -1 }),
    ).not.toHaveProperty('expires')
  })

  it('writes storage only on the saved origin', () => {
    const run = (origin: string) => {
      const local = new Map<string, string>()
      const session = new Map<string, string>()
      const store = (map: Map<string, string>) => ({
        setItem: (k: string, v: string) => map.set(k, v),
      })
      new Function(
        'location',
        'localStorage',
        'sessionStorage',
        storageRestoreScript(payload),
      )({ origin }, store(local), store(session))
      return { local: [...local], session: [...session] }
    }
    expect(run('https://app.example.com')).toEqual({
      local: [['token', 'local-secret']],
      session: [['tab', 'session-secret']],
    })
    expect(run('https://evil.test')).toEqual({ local: [], session: [] })
  })
})
