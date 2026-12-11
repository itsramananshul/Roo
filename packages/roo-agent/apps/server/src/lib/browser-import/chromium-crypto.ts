/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Chromium's macOS password encryption ("v10"): AES-128-CBC with a key
 * derived by PBKDF2-HMAC-SHA1 from the "<Name> Safe Storage" Keychain secret,
 * salt "saltysalt", 1003 iterations, and an IV of sixteen spaces. Keys and
 * plaintext stay in memory and are never logged.
 */

import { createDecipheriv, pbkdf2Sync } from 'node:crypto'

const SALT = 'saltysalt'
const ITERATIONS = 1003
const KEY_BYTES = 16
const IV = Buffer.alloc(16, 0x20)
const PREFIX = 'v10'

export function deriveChromiumKey(keychainSecret: string): Buffer {
  return pbkdf2Sync(keychainSecret, SALT, ITERATIONS, KEY_BYTES, 'sha1')
}

/**
 * Returns the plaintext, or null when the value isn't "v10" data or the key
 * is wrong (bad padding). An empty value is an empty password.
 */
export function decryptChromiumValue(
  value: Uint8Array,
  key: Buffer,
): string | null {
  const data = Buffer.from(value)
  if (data.length === 0) return ''
  if (data.subarray(0, PREFIX.length).toString('latin1') !== PREFIX) {
    return null
  }
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, IV)
    const plain = Buffer.concat([
      decipher.update(data.subarray(PREFIX.length)),
      decipher.final(),
    ])
    return new TextDecoder('utf-8', { fatal: true }).decode(plain)
  } catch {
    return null
  }
}

/** Decrypts one saved value; null when it can't be read with this key. */
export type ChromiumValueDecryptor = (value: Uint8Array) => string | null

const WINDOWS_PREFIXES = ['v10', 'v11']
/** App-Bound Encryption: only the browser's own elevated service can read it. */
const APP_BOUND_PREFIX = 'v20'
const GCM_NONCE_BYTES = 12
const GCM_TAG_BYTES = 16

/**
 * Chromium's Windows password encryption ("v10"/"v11"): AES-256-GCM with the
 * 32-byte key from Local State (unsealed with DPAPI), a 12-byte nonce after
 * the prefix and a 16-byte tag at the end. Returns null for anything else,
 * including App-Bound ("v20") values and a wrong key.
 */
export function decryptChromiumValueWindows(
  value: Uint8Array,
  key: Buffer,
): string | null {
  const data = Buffer.from(value)
  if (data.length === 0) return ''
  const prefix = data.subarray(0, 3).toString('latin1')
  if (!WINDOWS_PREFIXES.includes(prefix)) return null
  if (data.length < 3 + GCM_NONCE_BYTES + GCM_TAG_BYTES) return null
  try {
    const nonce = data.subarray(3, 3 + GCM_NONCE_BYTES)
    const tag = data.subarray(data.length - GCM_TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([
      decipher.update(data.subarray(3 + GCM_NONCE_BYTES, -GCM_TAG_BYTES)),
      decipher.final(),
    ])
    return new TextDecoder('utf-8', { fatal: true }).decode(plain)
  } catch {
    return null
  }
}

/** Whether a saved value uses App-Bound Encryption, which Roo can't read. */
export function isAppBoundValue(value: Uint8Array | null): boolean {
  return (
    !!value &&
    value.length >= 3 &&
    Buffer.from(value.subarray(0, 3)).toString('latin1') === APP_BOUND_PREFIX
  )
}
