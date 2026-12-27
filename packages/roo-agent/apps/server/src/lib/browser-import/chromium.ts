/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Reads a Chromium-family profile (Edge, Brave, Comet, Opera; Chrome's
 * layout too) straight from its data folder, so it works while the browser
 * runs or after it was uninstalled: `Local State` names the profiles,
 * `Bookmarks` is JSON, `History` and `Login Data` are SQLite read from a
 * private copy.
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IMPORT_LIMITS } from './browsers'
import { type ChromiumValueDecryptor, isAppBoundValue } from './chromium-crypto'
import {
  clip,
  directoryExists,
  fileExists,
  isWebUrl,
  readSqliteCopy,
} from './files'
import type {
  ImportedBookmark,
  ImportedHistoryEntry,
  ImportedLogin,
} from './types'

export interface ChromiumProfile {
  /** Folder name under the data folder; '.' when the data sits at its root. */
  id: string
  name: string
  dir: string
  bookmarks: boolean
  history: boolean
  passwords: boolean
}

const LOGIN_FILES = ['Login Data', 'Login Data For Account'] as const

/** Microseconds from 1601-01-01 (Chromium's epoch) to 1970-01-01. */
const CHROMIUM_EPOCH_OFFSET_US = 11_644_473_600_000_000

export function chromiumTimeToMs(value: number | bigint): number {
  const micros = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isFinite(micros) || micros <= 0) return 0
  return Math.floor((micros - CHROMIUM_EPOCH_OFFSET_US) / 1000)
}

function msToChromiumTime(ms: number): number {
  return ms * 1000 + CHROMIUM_EPOCH_OFFSET_US
}

async function readProfileNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  let text: string
  try {
    text = await readFile(join(root, 'Local State'), 'utf8')
  } catch {
    return names
  }
  try {
    const cache = (JSON.parse(text) as { profile?: { info_cache?: unknown } })
      .profile?.info_cache
    if (cache && typeof cache === 'object') {
      for (const [id, info] of Object.entries(cache)) {
        const name = (info as { name?: unknown } | null)?.name
        names.set(id, typeof name === 'string' && name ? name : id)
      }
    }
  } catch {
    // A damaged Local State only loses the friendly names.
  }
  return names
}

async function describeProfile(
  id: string,
  name: string,
  dir: string,
): Promise<ChromiumProfile> {
  const [bookmarks, history, ...logins] = await Promise.all([
    fileExists(join(dir, 'Bookmarks')),
    fileExists(join(dir, 'History')),
    ...LOGIN_FILES.map((file) => fileExists(join(dir, file))),
  ])
  return {
    id,
    name,
    dir,
    bookmarks,
    history,
    passwords: logins.some(Boolean),
  }
}

/**
 * Lists profiles with something to import. Profile folders come from Local
 * State (falling back to Default and Profile N folders); Opera keeps its one
 * profile at the root of its folder, which is listed as '.'.
 */
export async function detectChromiumProfiles(
  root: string,
): Promise<ChromiumProfile[]> {
  if (!(await directoryExists(root))) return []
  const names = await readProfileNames(root)
  const ids = new Set(names.keys())
  if (ids.size === 0) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        (entry.name === 'Default' || /^Profile \d+$/.test(entry.name))
      ) {
        ids.add(entry.name)
      }
    }
  }

  const profiles: ChromiumProfile[] = []
  const rootProfile = await describeProfile('.', 'Default', root)
  if (rootProfile.bookmarks || rootProfile.history || rootProfile.passwords) {
    profiles.push(rootProfile)
  }
  for (const id of [...ids].sort()) {
    // Local State keys are folder names; never follow one out of the root.
    if (id.includes('/') || id.includes('\\') || id === '.' || id === '..') {
      continue
    }
    const dir = join(root, id)
    if (!(await directoryExists(dir))) continue
    const profile = await describeProfile(id, names.get(id) ?? id, dir)
    if (profile.bookmarks || profile.history || profile.passwords) {
      profiles.push(profile)
    }
  }
  return profiles
}

interface ChromiumBookmarkNode {
  type?: unknown
  name?: unknown
  url?: unknown
  children?: unknown
}

/**
 * Converts the `Bookmarks` JSON. Bookmarks-bar items land at the top of the
 * import; "Other bookmarks" and "Mobile bookmarks" become folders.
 */
export function parseChromiumBookmarks(json: string): ImportedBookmark[] {
  const roots = (JSON.parse(json) as { roots?: Record<string, unknown> }).roots
  if (!roots || typeof roots !== 'object') return []
  let budget: number = IMPORT_LIMITS.MAX_BOOKMARK_NODES

  const convert = (node: unknown, depth: number): ImportedBookmark | null => {
    if (budget <= 0 || depth > IMPORT_LIMITS.MAX_BOOKMARK_DEPTH) return null
    if (!node || typeof node !== 'object') return null
    const { type, name, url, children } = node as ChromiumBookmarkNode
    const title = clip(
      typeof name === 'string' ? name : '',
      IMPORT_LIMITS.MAX_TITLE_CHARS,
    )
    if (type === 'url') {
      if (
        typeof url !== 'string' ||
        !url ||
        url.length > IMPORT_LIMITS.MAX_URL_CHARS
      ) {
        return null
      }
      budget--
      return { title, url }
    }
    if (type === 'folder') {
      budget--
      return { title, children: convertList(children, depth + 1) }
    }
    return null
  }

  const convertList = (list: unknown, depth: number): ImportedBookmark[] =>
    Array.isArray(list)
      ? list
          .map((child) => convert(child, depth))
          .filter((child): child is ImportedBookmark => child !== null)
      : []

  const childrenOf = (key: string) =>
    convertList((roots[key] as ChromiumBookmarkNode | undefined)?.children, 1)

  const result = childrenOf('bookmark_bar')
  const other = childrenOf('other')
  if (other.length) result.push({ title: 'Other bookmarks', children: other })
  const mobile = childrenOf('synced')
  if (mobile.length)
    result.push({ title: 'Mobile bookmarks', children: mobile })
  const custom = roots.custom_root
  if (custom && typeof custom === 'object') {
    for (const key of ['speedDial', 'unsorted', 'userRoot']) {
      const folder = convert((custom as Record<string, unknown>)[key], 1)
      if (folder?.children?.length) result.push(folder)
    }
  }
  return result
}

export async function readChromiumBookmarks(
  profile: ChromiumProfile,
): Promise<ImportedBookmark[]> {
  if (!profile.bookmarks) return []
  return parseChromiumBookmarks(
    await readFile(join(profile.dir, 'Bookmarks'), 'utf8'),
  )
}

/** The most-visited web pages from the recent window, newest first on ties. */
export async function readChromiumHistory(
  profile: ChromiumProfile,
  now = Date.now(),
): Promise<ImportedHistoryEntry[]> {
  if (!profile.history) return []
  const since = msToChromiumTime(now - IMPORT_LIMITS.HISTORY_DAYS * 86_400_000)
  const rows = await readSqliteCopy(join(profile.dir, 'History'), (db) =>
    db
      .query<
        {
          url: string
          title: string | null
          visit_count: number
          last_visit_time: number
        },
        [number, number]
      >(
        `SELECT url, title, visit_count, last_visit_time FROM urls
         WHERE hidden = 0 AND last_visit_time >= ?
           AND (url LIKE 'http://%' OR url LIKE 'https://%')
         ORDER BY visit_count DESC, last_visit_time DESC LIMIT ?`,
      )
      .all(since, IMPORT_LIMITS.MAX_HISTORY_ENTRIES),
  )
  return rows
    .filter((row) => row.url.length <= IMPORT_LIMITS.MAX_URL_CHARS)
    .map((row) => ({
      url: row.url,
      title: clip(row.title ?? '', IMPORT_LIMITS.MAX_TITLE_CHARS),
      visitCount: row.visit_count,
      lastVisitMs: chromiumTimeToMs(row.last_visit_time),
    }))
}

interface LoginRow {
  origin_url: string
  username_value: string | null
  password_value: Uint8Array | null
}

/** Encrypted login rows from both login stores; nothing is decrypted yet. */
export async function readChromiumLoginRows(
  profile: ChromiumProfile,
): Promise<LoginRow[]> {
  const rows: LoginRow[] = []
  for (const file of LOGIN_FILES) {
    const path = join(profile.dir, file)
    if (!(await fileExists(path))) continue
    rows.push(
      ...(await readSqliteCopy(path, (db) =>
        db
          .query<LoginRow, []>(
            `SELECT origin_url, username_value, password_value FROM logins
             WHERE blacklisted_by_user = 0`,
          )
          .all(),
      )),
    )
  }
  return rows
}

export interface DecryptedLogins {
  logins: ImportedLogin[]
  /** Rows that couldn't be decrypted or aren't web logins. */
  skipped: number
  /** Rows sealed with App-Bound Encryption (Windows), which Roo can't read. */
  appBound: number
}

/**
 * Decrypts rows with one key (macOS: decryptChromiumValue with the derived
 * Keychain key; Windows: decryptChromiumValueWindows with the DPAPI key).
 * Duplicates across the two login stores are dropped. `decrypted === 0`
 * with rows present means the key is wrong, or every value is App-Bound.
 */
export function decryptLoginRows(
  rows: LoginRow[],
  decrypt: ChromiumValueDecryptor,
): DecryptedLogins & { decrypted: number } {
  const seen = new Set<string>()
  const logins: ImportedLogin[] = []
  let skipped = 0
  let decrypted = 0
  let appBound = 0
  for (const row of rows) {
    if (isAppBoundValue(row.password_value)) {
      appBound++
      skipped++
      continue
    }
    if (!row.password_value || row.password_value.length === 0) {
      skipped++
      continue
    }
    const password = decrypt(row.password_value)
    if (password === null) {
      skipped++
      continue
    }
    decrypted++
    if (!password || !isWebUrl(row.origin_url)) {
      skipped++
      continue
    }
    const username = row.username_value ?? ''
    const dedupeKey = `${row.origin_url}\n${username}\n${password}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    logins.push({ url: row.origin_url, username, password })
  }
  return { logins, skipped, decrypted, appBound }
}
