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
