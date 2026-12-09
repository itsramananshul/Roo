import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fileKeyProvider,
  SecretVault,
} from '../../../src/lib/vault/secret-vault'
import { totp } from '../../../src/lib/vault/totp'
import {
  normalizeSite,
  siteMatches,
  TotpStore,
} from '../../../src/lib/vault/totp-store'

const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function store(now = () => 1_111_111_111_000) {
  const dir = mkdtempSync(join(tmpdir(), 'roo-totp-test-'))
  dirs.push(dir)
  return {
    dir,
    store: new TotpStore(dir, new SecretVault(fileKeyProvider(dir)), now),
  }
}

describe('TotpStore', () => {
  it('is off until the user turns it on', async () => {
    const { store: totpStore } = store()
    expect(totpStore.isEnabled()).toBe(false)
    expect((await totpStore.setEnabled(true)).enabled).toBe(true)
    expect(totpStore.isEnabled()).toBe(true)
  })

  it('stores keys encrypted and lists only sites and labels', async () => {
    const { dir, store: totpStore } = store()
    const entry = await totpStore.add({
      site: 'https://www.Example.com/login',
      key: KEY,
      label: 'work',
    })
    expect(entry.site).toBe('example.com')
    const file = readFileSync(join(dir, 'totp.json'), 'utf8')
    expect(file).not.toContain(KEY)
    expect(JSON.stringify(totpStore.settings())).not.toContain(KEY)
    expect(totpStore.settings().entries).toEqual([
      expect.objectContaining({
        id: entry.id,
        site: 'example.com',
        label: 'work',
      }),
    ])
  })

  it('generates the current code and finds keys by page host', async () => {
    const { store: totpStore } = store()
    const entry = await totpStore.add({ site: 'example.com', key: KEY })
    expect(
      totpStore.entriesFor('accounts.example.com').map((e) => e.id),
    ).toEqual([entry.id])
    expect(totpStore.entriesFor('example.com.evil.test')).toEqual([])
    const { code, secondsLeft } = await totpStore.currentCode(entry.id)
    expect(code).toBe(
      totp(Buffer.from('12345678901234567890'), 1_111_111_111_000),
    )
    expect(secondsLeft).toBe(29)
    expect(totpStore.settings().entries[0]?.lastUsedAt).toBe(1_111_111_111_000)
  })

  it('removes keys', async () => {
    const { store: totpStore } = store()
    const entry = await totpStore.add({ site: 'example.com', key: KEY })
    expect(await totpStore.remove(entry.id)).toBe(true)
    expect(await totpStore.remove(entry.id)).toBe(false)
    expect(totpStore.settings().entries).toEqual([])
  })
})

describe('sites', () => {
  it('normalizes hosts and matches subdomains only', () => {
    expect(normalizeSite('WWW.github.com')).toBe('github.com')
    expect(normalizeSite('https://login.example.co.uk/path')).toBe(
      'login.example.co.uk',
    )
    expect(normalizeSite('not a host')).toBeNull()
    expect(siteMatches('github.com', 'github.com')).toBe(true)
    expect(siteMatches('github.com', 'gist.github.com')).toBe(true)
    expect(siteMatches('github.com', 'evilgithub.com')).toBe(false)
  })
})
