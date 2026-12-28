import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fileKeyProvider,
  keychainKeyProvider,
  SecretVault,
  type SecurityRunner,
  warnWhenUnavailable,
  writePrivateFile,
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

  it('never makes a new key when opening a value after the key file is gone', async () => {
    const dir = tempDir()
    const sealed = await new SecretVault(fileKeyProvider(dir)).seal('x', 'p')
    rmSync(join(dir, 'vault.key'))
    await expect(
      new SecretVault(fileKeyProvider(dir)).open(sealed, 'p'),
    ).rejects.toThrow(/missing/)
    expect(existsSync(join(dir, 'vault.key'))).toBe(false)

    writeFileSync(join(dir, 'vault.key'), 'damaged')
    await expect(
      new SecretVault(fileKeyProvider(dir)).open(sealed, 'p'),
    ).rejects.toThrow(/damaged/)
    expect(readFileSync(join(dir, 'vault.key'), 'utf8')).toBe('damaged')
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

describe('fileKeyProvider', () => {
  it('gives every Roo that starts at once the same key', async () => {
    const dir = tempDir()
    // Each provider stands for another open Roo on the same data folder.
    const keys = await Promise.all(
      Array.from({ length: 8 }, () => fileKeyProvider(dir).getKey()),
    )
    const saved = await fileKeyProvider(dir).getKey()
    expect(keys.filter((key) => !key.equals(saved))).toEqual([])
  })
})

describe('a lost key file', () => {
  const RECORDS = JSON.stringify({ enabled: false, entries: [{ id: 'a' }] })

  it('is put back from memory while Roo runs, so nothing is set aside', async () => {
    const dir = tempDir()
    const vault = new SecretVault(fileKeyProvider(dir))
    const sealed = await vault.seal('old', 'p')
    writeFileSync(join(dir, 'totp.json'), RECORDS)
    for (const lose of [
      () => rmSync(join(dir, 'vault.key')),
      () => writeFileSync(join(dir, 'vault.key'), ''),
    ]) {
      lose()
      expect(await vault.open(sealed, 'p')).toBe('old')
      lose()
      const next = await vault.seal('new', 'p')
      // As after a restart: both open with the key in the file.
      const restarted = new SecretVault(fileKeyProvider(dir))
      expect(await restarted.open(sealed, 'p')).toBe('old')
      expect(await restarted.open(next, 'p')).toBe('new')
      expect(readFileSync(join(dir, 'totp.json'), 'utf8')).toBe(RECORDS)
    }
  })

  it('leaves every file in place when it cannot be read or no new one can be made', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'totp.json'), RECORDS)
    mkdirSync(join(dir, 'vault.key'))
    await expect(fileKeyProvider(dir).getKey()).rejects.toThrow()
    expect(readFileSync(join(dir, 'totp.json'), 'utf8')).toBe(RECORDS)
    expect(readdirSync(dir).some((name) => name.includes('corrupt'))).toBe(
      false,
    )
  })
})

describe('keychainKeyProvider', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64')

  function fakeSecurity(findCodes: number[], stored = KEY) {
    const calls: Array<{ args: string[]; stdin?: string }> = []
    let finds = 0
    const run: SecurityRunner = async (args, stdin) => {
      calls.push({ args, stdin })
      if (args[0] === 'find-generic-password') {
        const code = findCodes[Math.min(finds++, findCodes.length - 1)]
        return { code, stdout: code === 0 ? `${stored}\n` : '' }
      }
      return { code: 0, stdout: '' }
    }
    return { run, calls }
  }

  it('uses the stored key without writing anything', async () => {
    const fake = fakeSecurity([0])
    const key = await keychainKeyProvider(fake.run).getKey()
    expect(key.toString('base64')).toBe(KEY)
    expect(fake.calls.some((c) => c.args[0] === '-i')).toBe(false)
  })

  it('creates a key only when the item does not exist, never overwriting', async () => {
    const fake = fakeSecurity([44, 0])
    const key = await keychainKeyProvider(fake.run).getKey()
    expect(key.toString('base64')).toBe(KEY)
    const add = fake.calls.find((c) => c.args[0] === '-i')
    expect(add?.stdin).toContain('add-generic-password')
    expect(add?.stdin).not.toContain(' -U ')
  })

  it('refuses to make a new key when the Keychain is locked or denies access', async () => {
    for (const code of [51, 128, 1]) {
      const fake = fakeSecurity([code])
      await expect(keychainKeyProvider(fake.run).getKey()).rejects.toThrow(
        /locked or refused/,
      )
      expect(fake.calls.some((c) => c.args[0] === '-i')).toBe(false)
    }
  })

  it('puts the old records back when the new key cannot be stored', async () => {
    const dir = tempDir()
    const records = JSON.stringify({ enabled: true, entries: [{ id: 'a' }] })
    writeFileSync(join(dir, 'totp.json'), records)
    mkdirSync(join(dir, 'storage-states'))
    writeFileSync(join(dir, 'storage-states', 'a.json'), '{}')
    const provider = keychainKeyProvider(fakeSecurity([44]).run, dir)
    await expect(provider.getKey()).rejects.toThrow(/Could not store/)
    expect(readFileSync(join(dir, 'totp.json'), 'utf8')).toBe(records)
    expect(readdirSync(join(dir, 'storage-states'))).toEqual(['a.json'])
    expect(readdirSync(dir).some((name) => name.includes('corrupt'))).toBe(
      false,
    )
  })

  it('sets nothing aside when another Roo made the key meanwhile', async () => {
    const dir = tempDir()
    const records = JSON.stringify({ enabled: true, entries: [{ id: 'a' }] })
    writeFileSync(join(dir, 'totp.json'), records)
    const fake = fakeSecurity([44, 0])
    const key = await keychainKeyProvider(fake.run, dir).getKey()
    expect(key.toString('base64')).toBe(KEY)
    expect(fake.calls.some((c) => c.args[0] === '-i')).toBe(false)
    expect(readFileSync(join(dir, 'totp.json'), 'utf8')).toBe(records)
  })

  it('never makes a key or moves a file to open an old value', async () => {
    const dir = tempDir()
    const sealed = await new SecretVault(fileKeyProvider(tempDir())).seal(
      'x',
      'p',
    )
    const records = JSON.stringify({ enabled: true, entries: [{ id: 'a' }] })
    writeFileSync(join(dir, 'totp.json'), records)
    const fake = fakeSecurity([44])
    // As the app builds it on a Mac.
    const vault = new SecretVault(
      warnWhenUnavailable(keychainKeyProvider(fake.run, dir)),
    )
    // Known from the start, not only once a value was needed.
    expect((await vault.keyProblem())?.reason).toBe('missing')
    await expect(vault.open(sealed, 'p')).rejects.toThrow(/missing/)
    expect((await vault.keyProblem())?.reason).toBe('missing')
    expect(fake.calls.some((c) => c.args[0] === '-i')).toBe(false)
    expect(readFileSync(join(dir, 'totp.json'), 'utf8')).toBe(records)
  })

  it('looks for the key without asking for its value, which could bring up a prompt', async () => {
    const fake = fakeSecurity([0, 51, 44, 0])
    const vault = new SecretVault(
      warnWhenUnavailable(keychainKeyProvider(fake.run)),
    )
    expect(await vault.keyProblem()).toBeUndefined()
    // A Keychain that does not answer is no proof that the key is gone.
    expect(await vault.keyProblem()).toBeUndefined()
    expect(await vault.keyProblem()).toEqual({
      reason: 'missing',
      message: expect.stringContaining('"Roo Secret Vault"'),
    })
    // Put back: no restart and no use of the key needed.
    expect(await vault.keyProblem()).toBeUndefined()
    expect(fake.calls).toHaveLength(4)
    for (const { args } of fake.calls) {
      expect(args[0]).toBe('find-generic-password')
      expect(args).not.toContain('-w')
      expect(args).not.toContain('-g')
    }
  })

  it('reports a failed store instead of inventing a key', async () => {
    const fake = fakeSecurity([44, 44])
    await expect(keychainKeyProvider(fake.run).getKey()).rejects.toThrow(
      /Could not store/,
    )
  })
})

describe('writePrivateFile', () => {
  it('leaves no copy behind when the file cannot be replaced', async () => {
    const dir = tempDir()
    const target = join(dir, 'taken')
    mkdirSync(target)
    await expect(writePrivateFile(target, 'secret')).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['taken'])
  })

  it('creates the parent folder and nothing else beside the file', async () => {
    const dir = tempDir()
    const target = join(dir, 'vault', 'vault.key')
    await writePrivateFile(target, 'secret')
    expect(readFileSync(target, 'utf8')).toBe('secret')
    expect(readdirSync(dir)).toEqual(['vault'])
    expect(readdirSync(join(dir, 'vault'))).toEqual(['vault.key'])
  })
})
