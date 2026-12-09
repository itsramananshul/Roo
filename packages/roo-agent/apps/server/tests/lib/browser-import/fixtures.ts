/**
 * Synthetic browser data for the browser-import tests: a fake home folder
 * with Chromium and Safari files built from scratch. No real browser data.
 */

import { Database } from 'bun:sqlite'
import { createCipheriv } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deriveChromiumKey } from '../../../src/lib/browser-import/chromium-crypto'

export const FAKE_SAFE_STORAGE_SECRET = 'fixture-safe-storage-secret'

/** Encrypts like Chromium on macOS ("v10", AES-128-CBC, IV of spaces). */
export function encryptChromiumValue(
  plain: string,
  secret = FAKE_SAFE_STORAGE_SECRET,
) {
  const cipher = createCipheriv(
    'aes-128-cbc',
    deriveChromiumKey(secret),
    Buffer.alloc(16, 0x20),
  )
  return Buffer.concat([
    Buffer.from('v10'),
    cipher.update(plain, 'utf8'),
    cipher.final(),
  ])
}

const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600_000_000
export const toChromiumTime = (ms: number) =>
  ms * 1000 + CHROMIUM_EPOCH_OFFSET_US

export function writeChromiumProfile(
  dir: string,
  opts: {
    bookmarks?: unknown
    history?: Array<{
      url: string
      title: string
      visits: number
      lastVisitMs: number
      hidden?: number
    }>
    logins?: Array<{
      url: string
      username: string
      password: Buffer | null
      blacklisted?: number
    }>
  },
) {
  mkdirSync(dir, { recursive: true })
  if (opts.bookmarks)
    writeFileSync(join(dir, 'Bookmarks'), JSON.stringify(opts.bookmarks))
  if (opts.history) {
    const db = new Database(join(dir, 'History'))
    db.run(
      `CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER,
        typed_count INTEGER DEFAULT 0, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)`,
    )
    for (const row of opts.history) {
      db.run(
        'INSERT INTO urls (url, title, visit_count, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?)',
        [
          row.url,
          row.title,
          row.visits,
          toChromiumTime(row.lastVisitMs),
          row.hidden ?? 0,
        ],
      )
    }
    db.close()
  }
  if (opts.logins) {
    const db = new Database(join(dir, 'Login Data'))
    db.run(
      `CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_value TEXT,
        password_value BLOB, signon_realm TEXT, blacklisted_by_user INTEGER DEFAULT 0)`,
    )
    for (const row of opts.logins) {
      db.run(
        'INSERT INTO logins (origin_url, username_value, password_value, signon_realm, blacklisted_by_user) VALUES (?, ?, ?, ?, ?)',
        [row.url, row.username, row.password, row.url, row.blacklisted ?? 0],
      )
    }
    db.close()
  }
}

export function writeLocalState(
  root: string,
  profiles: Record<string, string>,
) {
  mkdirSync(root, { recursive: true })
  const info_cache = Object.fromEntries(
    Object.entries(profiles).map(([id, name]) => [id, { name }]),
  )
  writeFileSync(
    join(root, 'Local State'),
    JSON.stringify({ profile: { info_cache } }),
  )
}

type PlistInput =
  | string
  | number
  | boolean
  | PlistInput[]
  | { [key: string]: PlistInput }

/** Minimal binary plist writer (strings, ints, bools, arrays, dicts). */
export function encodeBinaryPlist(value: PlistInput): Uint8Array {
  const objects: Buffer[] = []
  const lengthHeader = (type: number, length: number) => {
    if (length < 15) return Buffer.from([(type << 4) | length])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(length)
    return Buffer.concat([Buffer.from([(type << 4) | 0xf, 0x12]), size])
  }
  const ref = (n: number) => {
    const b = Buffer.alloc(2)
    b.writeUInt16BE(n)
    return b
  }
  const add = (input: PlistInput): number => {
    const index = objects.length
    objects.push(Buffer.alloc(0))
    if (typeof input === 'boolean') {
      objects[index] = Buffer.from([input ? 0x09 : 0x08])
    } else if (typeof input === 'number') {
      const b = Buffer.alloc(8)
      b.writeBigInt64BE(BigInt(input))
      objects[index] = Buffer.concat([Buffer.from([0x13]), b])
    } else if (typeof input === 'string') {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII check
      if (/^[\x00-\x7f]*$/.test(input)) {
        objects[index] = Buffer.concat([
          lengthHeader(0x5, input.length),
          Buffer.from(input, 'latin1'),
        ])
      } else {
        const utf16be = Buffer.from(input, 'utf16le').swap16()
        objects[index] = Buffer.concat([
          lengthHeader(0x6, utf16be.length / 2),
          utf16be,
        ])
      }
    } else if (Array.isArray(input)) {
      const refs = input.map(add)
      objects[index] = Buffer.concat([
        lengthHeader(0xa, refs.length),
        ...refs.map(ref),
      ])
    } else {
      const entries = Object.entries(input)
      const keys = entries.map(([key]) => add(key))
      const values = entries.map(([, v]) => add(v))
      objects[index] = Buffer.concat([
        lengthHeader(0xd, entries.length),
        ...keys.map(ref),
        ...values.map(ref),
      ])
    }
    return index
  }
  add(value)

  const header = Buffer.from('bplist00', 'latin1')
  const offsets: number[] = []
  let position = header.length
  for (const object of objects) {
    offsets.push(position)
    position += object.length
  }
  const offsetTable = Buffer.alloc(offsets.length * 4)
  for (const [i, offset] of offsets.entries()) {
    offsetTable.writeUInt32BE(offset, i * 4)
  }
  const trailer = Buffer.alloc(32)
  trailer.writeUInt8(4, 6)
  trailer.writeUInt8(2, 7)
  trailer.writeBigUInt64BE(BigInt(objects.length), 8)
  trailer.writeBigUInt64BE(0n, 16)
  trailer.writeBigUInt64BE(BigInt(position), 24)
  return new Uint8Array(
    Buffer.concat([header, ...objects, offsetTable, trailer]),
  )
}

const APPLE_EPOCH_SECONDS = 978_307_200

export function writeSafari(
  dir: string,
  opts: {
    bookmarks?: PlistInput
    history?: Array<{
      url: string
      title: string
      visits: number
      lastVisitMs: number
    }>
  },
) {
  mkdirSync(dir, { recursive: true })
  if (opts.bookmarks)
    writeFileSync(
      join(dir, 'Bookmarks.plist'),
      encodeBinaryPlist(opts.bookmarks),
    )
  if (opts.history) {
    const db = new Database(join(dir, 'History.db'))
    db.run(
      'CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER)',
    )
    db.run(
      'CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT)',
    )
    for (const row of opts.history) {
      const { lastInsertRowid } = db.run(
        'INSERT INTO history_items (url, visit_count) VALUES (?, ?)',
        [row.url, row.visits],
      )
      const seconds = row.lastVisitMs / 1000 - APPLE_EPOCH_SECONDS
      db.run(
        'INSERT INTO history_visits (history_item, visit_time, title) VALUES (?, ?, ?)',
        [lastInsertRowid, seconds - 3600, 'Older title'],
      )
      db.run(
        'INSERT INTO history_visits (history_item, visit_time, title) VALUES (?, ?, ?)',
        [lastInsertRowid, seconds, row.title],
      )
    }
    db.close()
  }
}
