/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Encryption for secrets Roo keeps on disk for the user: two-factor keys and
 * saved browser sessions (cookies and site storage).
 *
 * AES-256-GCM with a random 12-byte IV per value and the record's purpose as
 * additional data, so a ciphertext copied into another record fails to open.
 * The 32-byte key lives in the macOS Keychain (generic password "Roo Secret
 * Vault"); off macOS and under tests it is a 0600 file in the vault
 * directory. On macOS there is deliberately no fallback: a second key would
 * make every value sealed with the first one unreadable, so a locked or
 * refusing Keychain is reported instead. Nothing here logs a key or a value.
 */

import { spawn } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { getDataDir } from '../data-dir'
import { withFileLock } from '../file-lock'
import { logger } from '../logger'

const FORMAT = 'v1'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const KEYCHAIN_SERVICE = 'Roo Secret Vault'
const KEYCHAIN_ACCOUNT = 'vault-key'
/** Bounds the `security` CLI; a locked keychain prompt must not hang startup. */
const KEYCHAIN_TIMEOUT_MS = 15_000
/** `security` exit status for errSecItemNotFound: no key has been made yet. */
const SECURITY_ITEM_NOT_FOUND = 44

export const VAULT_DIR_MODE = 0o700
export const VAULT_FILE_MODE = 0o600

export interface VaultKeyProvider {
  /** Returns the vault key, creating and storing one on first use. */
  getKey(): Promise<Buffer>
}

export function vaultDir(base = getDataDir()): string {
  return join(base, 'vault')
}

/** Waits between tries to replace a file that is being read, about 2 s. */
const REPLACE_RETRY_MS = [5, 10, 20, 50, 100, 200, 500, 1000]

/**
 * Windows refuses to replace a file while another program reads it. Tries
 * again for as long as the waits above last, but no longer than `waitMs`.
 */
async function replaceFile(
  temp: string,
  path: string,
  waitMs = Number.POSITIVE_INFINITY,
): Promise<void> {
  const giveUpAt = performance.now() + waitMs
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      const wait = REPLACE_RETRY_MS[attempt]
      const inUse =
        process.platform === 'win32' &&
        ['EPERM', 'EACCES', 'EBUSY'].includes(code)
      if (!inUse || wait === undefined) throw error
      if (performance.now() + wait > giveUpAt) throw error
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

/** The temporary copies below: file name, writer's process number, random. */
export const PRIVATE_TEMP_PATTERN = /^(.+)\.(\d+)\.[0-9a-f]{12}\.tmp$/

/** The last save or removal called for each file that has one under way. */
const lastByFile = new Map<string, Promise<void>>()

/** Files with a save or removal under way. */
export function filesInUse(): number {
  return lastByFile.size
}

/**
 * Runs the saves and removals of one file in the order they were called: a
 * save can wait seconds for another program (`replaceFile`), and must not land
 * after a newer save or bring back a removed file. Other files do not wait.
 */
function inFileOrder(path: string, work: () => Promise<void>): Promise<void> {
  const full = resolve(path)
  // Windows treats names that differ only in case as one file.
  const file = process.platform === 'win32' ? full.toLowerCase() : full
  const result = (lastByFile.get(file) ?? Promise.resolve()).then(work)
  const finished = () => {
    if (lastByFile.get(file) === ended) lastByFile.delete(file)
  }
  // Never rejects, so a failure reaches its own caller but not the next one.
  const ended = result.then(finished, finished)
  lastByFile.set(file, ended)
  return result
}

/**
 * Writes a file atomically with owner-only permissions. `waitMs` limits the
 * wait for a program that has the file open (about 2 s otherwise).
 */
export function writePrivateFile(
  path: string,
  content: string | Buffer,
  waitMs?: number,
): Promise<void> {
  return inFileOrder(path, () => writeWhole(path, content, waitMs))
}

/** Removes a file `writePrivateFile` wrote; one that is gone is fine. */
export function removePrivateFile(path: string): Promise<void> {
  return inFileOrder(path, () => rm(path, { force: true }))
}

async function writeWhole(
  path: string,
  content: string | Buffer,
  waitMs?: number,
): Promise<void> {
  // dirname, not a '/' split: Windows paths use backslashes, and a '/' split
  // there made a stray folder named after the file minus its last letter.
  await mkdir(dirname(path), { recursive: true, mode: VAULT_DIR_MODE })
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, content, { mode: VAULT_FILE_MODE })
    await chmod(temp, VAULT_FILE_MODE)
    await replaceFile(temp, path, waitMs)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** A key kept in a 0600 file next to the vault's records. */
export function fileKeyProvider(dir: string): VaultKeyProvider {
  let cached: Promise<Buffer> | undefined
  const path = join(dir, 'vault.key')
  const read = async (): Promise<Buffer | undefined> => {
    try {
      const key = Buffer.from((await readFile(path, 'utf8')).trim(), 'base64')
      if (key.length === KEY_BYTES) return key
      throw new Error(
        `The file with Roo's encryption key (${path}) is damaged. Nothing was changed, but saved keys and sign-ins cannot be opened and new ones cannot be saved. If you have a backup of the file, put it back. If not, move the file away and save again: Roo then makes a new key. After that, add your two-factor keys and sign-ins again.`,
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    }
  }
  return {
    getKey() {
      cached ??= (async () =>
        (await read()) ??
        // Another open Roo may be making the key too. The first one stays: a
        // second would make everything sealed with it unreadable.
        withFileLock(path, async () => {
          const existing = await read()
          if (existing) return existing
          const key = randomBytes(KEY_BYTES)
          await writePrivateFile(path, key.toString('base64'))
          return key
        }))()
      cached.catch(() => {
        cached = undefined
      })
      return cached
    },
  }
}

export type SecurityRunner = (
  args: string[],
  stdin?: string,
) => Promise<{ code: number; stdout: string }>

const KEYCHAIN_UNAVAILABLE =
  'The macOS Keychain is locked or refused access to the Roo Secret Vault key. Unlock the Keychain (or allow access) and try again; nothing was changed.'

function runSecurity(
  args: string[],
  stdin?: string,
): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', args, {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let stdout = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('The Keychain did not answer.'))
    }, KEYCHAIN_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout })
    })
    child.stdin.end(stdin ?? '')
  })
}

/**
 * The key in the login Keychain. It is created through `security -i` reading
 * commands from stdin, so the key never appears in a process argument list.
 */
export function keychainKeyProvider(
  run: SecurityRunner = runSecurity,
): VaultKeyProvider {
  let cached: Promise<Buffer> | undefined
  return {
    getKey() {
      cached ??= (async () => {
        const findArgs = [
          'find-generic-password',
          '-s',
          KEYCHAIN_SERVICE,
          '-a',
          KEYCHAIN_ACCOUNT,
          '-w',
        ]
        const decode = (stdout: string) => {
          const key = Buffer.from(stdout.trim(), 'base64')
          if (key.length === KEY_BYTES) return key
          throw new Error('The vault key in the Keychain is damaged.')
        }
        const found = await run(findArgs)
        if (found.code === 0) return decode(found.stdout)
        // Only a definite "no such item" may create a key. Any other failure
        // (locked, denied, timed out) must not: replacing an existing key
        // would make every sealed value unreadable.
        if (found.code !== SECURITY_ITEM_NOT_FOUND) {
          throw new Error(KEYCHAIN_UNAVAILABLE)
        }
        const key = randomBytes(KEY_BYTES)
        // No -U: never overwrite a key that appeared in the meantime.
        await run(
          ['-i'],
          `add-generic-password -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -w "${key.toString('base64')}"\n`,
        )
        // `security -i` exits 0 even when a command fails: read it back and
        // use whatever key the Keychain now holds (ours, or a racing one).
        const stored = await run(findArgs)
        if (stored.code !== 0) {
          throw new Error('Could not store the vault key in the Keychain.')
        }
        return decode(stored.stdout)
      })()
      cached.catch(() => {
        cached = undefined
      })
      return cached
    },
  }
}

/**
 * The Keychain on macOS outside tests; the key file elsewhere. On macOS a
 * Keychain failure is reported, never papered over with a second key.
 */
export function defaultKeyProvider(dir: string): VaultKeyProvider {
  if (process.platform !== 'darwin' || process.env.NODE_ENV === 'test') {
    return fileKeyProvider(dir)
  }
  const keychain = keychainKeyProvider()
  return {
    async getKey() {
      try {
        return await keychain.getKey()
      } catch (error) {
        logger.warn('Secret vault: Keychain unavailable', {
          error: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },
  }
}

export class SecretVault {
  constructor(private readonly keys: VaultKeyProvider) {}

  /** Encrypts `plaintext`, bound to `purpose` (e.g. "totp:<id>"). */
  async seal(plaintext: string, purpose: string): Promise<string> {
    const key = await this.keys.getKey()
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(purpose, 'utf8'))
    const body = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ])
    const tag = cipher.getAuthTag()
    return `${FORMAT}:${Buffer.concat([iv, tag, body]).toString('base64')}`
  }

  /** Decrypts a sealed value; throws when it was altered or sealed for another purpose. */
  async open(sealed: string, purpose: string): Promise<string> {
    const [format, data] = sealed.split(':', 2)
    if (format !== FORMAT || !data) {
      throw new Error('Unknown secret format.')
    }
    const raw = Buffer.from(data, 'base64')
    if (raw.length < IV_BYTES + TAG_BYTES) throw new Error('Secret is damaged.')
    const key = await this.keys.getKey()
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      raw.subarray(0, IV_BYTES),
    )
    decipher.setAAD(Buffer.from(purpose, 'utf8'))
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES))
    try {
      return Buffer.concat([
        decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8')
    } catch {
      throw new Error('Secret could not be decrypted.')
    }
  }
}

/** Constant-time string comparison for secrets. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

let defaultVault: SecretVault | undefined

export function getSecretVault(): SecretVault {
  defaultVault ??= new SecretVault(defaultKeyProvider(vaultDir()))
  return defaultVault
}
