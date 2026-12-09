/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Reads Safari's bookmarks (`~/Library/Safari/Bookmarks.plist`, a binary
 * plist) and history (`History.db`, SQLite). macOS guards ~/Library/Safari
 * behind Full Disk Access, so every read maps EPERM to
 * `full-disk-access-required` for the settings page to explain. Passwords
 * live in the Keychain, which Roo can't read; the user exports them.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type PlistValue, parseBinaryPlist } from './binary-plist'
import { IMPORT_LIMITS } from './browsers'
import {
  clip,
  fileExists,
  isWebUrl,
  mapAccessError,
  readSqliteCopy,
} from './files'
import type { ImportedBookmark, ImportedHistoryEntry } from './types'

/** Seconds from 1970-01-01 to 2001-01-01, Safari's history epoch. */
const APPLE_EPOCH_SECONDS = 978_307_200

export interface SafariProfile {
  dir: string
  bookmarks: boolean
  history: boolean
}

/** Throws ImportAccessError('full-disk-access-required') without access. */
export async function detectSafari(dir: string): Promise<SafariProfile | null> {
  try {
    const [bookmarks, history] = await Promise.all([
      fileExists(join(dir, 'Bookmarks.plist')),
      fileExists(join(dir, 'History.db')),
    ])
    return bookmarks || history ? { dir, bookmarks, history } : null
  } catch (error) {
    return mapAccessError(error, 'full-disk-access-required', 'Safari')
  }
}

type PlistDict = { [key: string]: PlistValue }

const isDict = (value: PlistValue | undefined): value is PlistDict =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !(value instanceof Uint8Array)

/** Safari's fixed top-level lists and the folder names they import as. */
const SPECIAL_LISTS: Record<string, string | null> = {
  BookmarksBar: null,
  BookmarksMenu: 'Bookmarks menu',
  'com.apple.ReadingList': 'Reading list',
}

/**
 * Converts Bookmarks.plist. Favorites (BookmarksBar) land at the top of the
 * import, the menu and Reading List become folders, and the History proxy
 * entry is skipped.
 */
export function parseSafariBookmarks(plist: PlistValue): ImportedBookmark[] {
  if (!isDict(plist)) return []
  let budget: number = IMPORT_LIMITS.MAX_BOOKMARK_NODES

  const convert = (
    node: PlistValue,
    depth: number,
  ): ImportedBookmark | null => {
    if (budget <= 0 || depth > IMPORT_LIMITS.MAX_BOOKMARK_DEPTH) return null
    if (!isDict(node)) return null
    const type = node.WebBookmarkType
    if (type === 'WebBookmarkTypeLeaf') {
      const url = node.URLString
      if (
        typeof url !== 'string' ||
        !url ||
        url.length > IMPORT_LIMITS.MAX_URL_CHARS
      ) {
        return null
      }
      const info = isDict(node.URIDictionary) ? node.URIDictionary : {}
      const title = typeof info.title === 'string' ? info.title : ''
      budget--
      return { title: clip(title, IMPORT_LIMITS.MAX_TITLE_CHARS), url }
    }
    if (type === 'WebBookmarkTypeList') {
      budget--
      const title = typeof node.Title === 'string' ? node.Title : ''
      return {
        title: clip(title, IMPORT_LIMITS.MAX_TITLE_CHARS),
        children: convertList(node.Children, depth + 1),
      }
    }
    return null
  }

  const convertList = (list: PlistValue | undefined, depth: number) =>
    Array.isArray(list)
      ? list
          .map((child) => convert(child, depth))
          .filter((child): child is ImportedBookmark => child !== null)
      : []

  const result: ImportedBookmark[] = []
  const folders: ImportedBookmark[] = []
  for (const child of Array.isArray(plist.Children) ? plist.Children : []) {
    if (!isDict(child) || child.WebBookmarkType !== 'WebBookmarkTypeList') {
      const leaf = convert(child, 1)
      if (leaf) result.push(leaf)
      continue
    }
    const title = typeof child.Title === 'string' ? child.Title : ''
    if (title in SPECIAL_LISTS) {
      const children = convertList(child.Children, 1)
      const folderTitle = SPECIAL_LISTS[title]
      if (folderTitle === null) result.push(...children)
      else if (children.length) folders.push({ title: folderTitle, children })
      continue
    }
    const folder = convert(child, 1)
    if (folder) folders.push(folder)
  }
  return [...result, ...folders]
}

export async function readSafariBookmarks(
  profile: SafariProfile,
): Promise<ImportedBookmark[]> {
  if (!profile.bookmarks) return []
  try {
    const bytes = await readFile(join(profile.dir, 'Bookmarks.plist'))
    return parseSafariBookmarks(parseBinaryPlist(new Uint8Array(bytes)))
  } catch (error) {
    return mapAccessError(error, 'full-disk-access-required', 'Safari')
  }
}

export async function readSafariHistory(
  profile: SafariProfile,
  now = Date.now(),
): Promise<ImportedHistoryEntry[]> {
  if (!profile.history) return []
  const since =
    (now - IMPORT_LIMITS.HISTORY_DAYS * 86_400_000) / 1000 - APPLE_EPOCH_SECONDS
  try {
    const rows = await readSqliteCopy(join(profile.dir, 'History.db'), (db) =>
      db
        .query<
          {
            url: string
            title: string | null
            visit_count: number
            last_visit: number
          },
          [number, number]
        >(
          // SQLite returns the bare `title` from the row that holds MAX().
          `SELECT i.url AS url, i.visit_count AS visit_count,
                  MAX(v.visit_time) AS last_visit, v.title AS title
           FROM history_items i JOIN history_visits v ON v.history_item = i.id
           WHERE v.visit_time >= ?
             AND (i.url LIKE 'http://%' OR i.url LIKE 'https://%')
           GROUP BY i.id
           ORDER BY i.visit_count DESC, last_visit DESC LIMIT ?`,
        )
        .all(since, IMPORT_LIMITS.MAX_HISTORY_ENTRIES),
    )
    return rows
      .filter(
        (row) =>
          isWebUrl(row.url) && row.url.length <= IMPORT_LIMITS.MAX_URL_CHARS,
      )
      .map((row) => ({
        url: row.url,
        title: clip(row.title ?? '', IMPORT_LIMITS.MAX_TITLE_CHARS),
        visitCount: row.visit_count,
        lastVisitMs: Math.floor((row.last_visit + APPLE_EPOCH_SECONDS) * 1000),
      }))
  } catch (error) {
    return mapAccessError(error, 'full-disk-access-required', 'Safari')
  }
}
