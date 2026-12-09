import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fileKeyProvider,
  SecretVault,
} from '../../../src/lib/vault/secret-vault'

const dirs: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'roo-vault-test-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('SecretVault', () => {
  it('seals and opens a value without storing it in the clear', async () => {
    const dir = tempDir()
    const vault = new SecretVault(fileKeyProvider(dir))
    const sealed = await vault.seal('hunter2-secret', 'totp:a')
    expect(sealed.startsWith('v1:')).toBe(true)
    expect(sealed).not.toContain('hunter2')
    expect(await vault.open(sealed, 'totp:a')).toBe('hunter2-secret')
    // Two seals of one value differ (random IV).
    expect(await vault.seal('hunter2-secret', 'totp:a')).not.toBe(sealed)
  })

  it('refuses a value sealed for another purpose or altered', async () => {
    const vault = new SecretVault(fileKeyProvider(tempDir()))
    const sealed = await vault.seal('value', 'totp:a')
    await expect(vault.open(sealed, 'totp:b')).rejects.toThrow('decrypted')
    const raw = Buffer.from(sealed.slice(3), 'base64')
    raw[raw.length - 1] ^= 1
    await expect(
      vault.open(`v1:${raw.toString('base64')}`, 'totp:a'),
    ).rejects.toThrow('decrypted')
  })

  it('keeps the key in an owner-only file and reuses it', async () => {
    const dir = tempDir()
    const sealed = await new SecretVault(fileKeyProvider(dir)).seal('x', 'p')
    const keyFile = join(dir, 'vault.key')
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    expect(Buffer.from(readFileSync(keyFile, 'utf8'), 'base64')).toHaveLength(
      32,
    )
    // A new provider over the same directory opens old values.
    expect(await new SecretVault(fileKeyProvider(dir)).open(sealed, 'p')).toBe(
      'x',
    )
  })
})
