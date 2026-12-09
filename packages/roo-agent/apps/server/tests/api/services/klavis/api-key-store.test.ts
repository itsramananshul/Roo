/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KlavisApiKeyStore,
  normalizeKlavisApiKey,
} from '../../../../src/api/services/klavis/api-key-store'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-klavis-store-test-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('KlavisApiKeyStore', () => {
  it('has no key until the user saves one', async () => {
    const store = new KlavisApiKeyStore({ dataDir: () => dir, env: {} })
    expect(await store.read()).toBeNull()
    await store.save(' abc ')
    expect(await store.read()).toEqual({ key: 'abc', source: 'settings' })
    await store.clear()
    expect(await store.read()).toBeNull()
  })

  it('prefers ROO_KLAVIS_API_KEY, then the legacy name, over the saved key', async () => {
    const saved = new KlavisApiKeyStore({ dataDir: () => dir, env: {} })
    await saved.save('from-settings')
    expect(
      await new KlavisApiKeyStore({
        dataDir: () => dir,
        env: { ROO_KLAVIS_API_KEY: 'from-env' },
      }).read(),
    ).toEqual({ key: 'from-env', source: 'env' })
    expect(
      await new KlavisApiKeyStore({
        dataDir: () => dir,
        env: { BROWSEROS_KLAVIS_API_KEY: 'from-old-env' },
      }).read(),
    ).toEqual({ key: 'from-old-env', source: 'env' })
  })
})

describe('normalizeKlavisApiKey', () => {
  it('rejects empty, spaced and oversized keys', () => {
    expect(() => normalizeKlavisApiKey('   ')).toThrow('Enter a Klavis')
    expect(() => normalizeKlavisApiKey('a b')).toThrow('spaces')
    expect(() => normalizeKlavisApiKey('x'.repeat(513))).toThrow('too long')
    expect(normalizeKlavisApiKey('\tkey\n')).toBe('key')
  })
})
