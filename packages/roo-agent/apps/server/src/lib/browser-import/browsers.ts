/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The browsers Roo can import from on macOS and Windows and, per data type,
 * which path does the import.
 *
 * Roo's browser ships Chromium's built-in importer extended with a Google
 * Chrome source (chrome://settings/importData). It reads Chrome's Bookmarks,
 * History and Login Data, keeps history visit dates and writes passwords
 * straight into the password manager, so every Chrome data type goes there.
 * It only knows Google Chrome's folder, though, and its Safari source is
 * upstream's bookmarks-only one, so the other browsers use Roo's own reader
 * (this folder) and the extension writes the result through chrome.bookmarks
 * and chrome.history; passwords become a Chrome-format CSV the user imports
 * on chrome://password-manager/settings. Safari keeps passwords in the
 * Keychain, which apps cannot read, so that cell is a manual export.
 */

import { join } from 'node:path'

export type BrowserId =
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'comet'
  | 'opera'
  | 'safari'

export type ImportDataType = 'bookmarks' | 'history' | 'passwords'

export const IMPORT_DATA_TYPES: readonly ImportDataType[] = [
  'bookmarks',
  'history',
  'passwords',
]

/**
 * builtin: the browser's own importer (chrome://settings/importData).
 * roo: read here, written by the extension (passwords via a CSV file).
 * manual: the user exports from the other app and imports the file.
 */
export type ImportMethod = 'builtin' | 'roo' | 'manual'

/** A data folder on Windows, under %LOCALAPPDATA% or %APPDATA%. */
export interface WindowsDataDir {
  base: 'LOCALAPPDATA' | 'APPDATA'
  path: string
}

interface BrowserBase {
  id: BrowserId
  name: string
  /**
   * Data folder per OS: on macOS relative to the home directory. A browser
   * without one for this OS isn't looked for.
   */
  dirs: { darwin?: string; win32?: WindowsDataDir }
  methods: Record<ImportDataType, ImportMethod>
}

export interface ChromiumBrowser extends BrowserBase {
  kind: 'chromium'
  /**
   * macOS: Keychain services that may hold the "Safe Storage" key, tried in
   * order. (On Windows the key is in Local State, sealed with DPAPI.)
   * A lookup of an item that does not exist fails without a macOS prompt,
   * so unverified spellings cost nothing.
   */
  keychainServices: readonly string[]
}

export interface SafariBrowser extends BrowserBase {
  kind: 'safari'
}

export type BrowserDefinition = ChromiumBrowser | SafariBrowser

const ROO_READER: Record<ImportDataType, ImportMethod> = {
  bookmarks: 'roo',
  history: 'roo',
  passwords: 'roo',
}

export const BROWSERS: readonly BrowserDefinition[] = [
  {
    id: 'chrome',
    kind: 'chromium',
    name: 'Google Chrome',
    dirs: {
      darwin: 'Library/Application Support/Google/Chrome',
      win32: { base: 'LOCALAPPDATA', path: 'Google/Chrome/User Data' },
    },
    keychainServices: ['Chrome Safe Storage'],
    methods: { bookmarks: 'builtin', history: 'builtin', passwords: 'builtin' },
  },
  {
    id: 'safari',
    kind: 'safari',
    name: 'Safari',
    dirs: { darwin: 'Library/Safari' },
    methods: { bookmarks: 'roo', history: 'roo', passwords: 'manual' },
  },
  {
    id: 'edge',
    kind: 'chromium',
    name: 'Microsoft Edge',
    dirs: {
      darwin: 'Library/Application Support/Microsoft Edge',
      win32: { base: 'LOCALAPPDATA', path: 'Microsoft/Edge/User Data' },
    },
    keychainServices: ['Microsoft Edge Safe Storage'],
    methods: ROO_READER,
  },
  {
    id: 'brave',
    kind: 'chromium',
    name: 'Brave',
    dirs: {
      darwin: 'Library/Application Support/BraveSoftware/Brave-Browser',
      win32: {
        base: 'LOCALAPPDATA',
        path: 'BraveSoftware/Brave-Browser/User Data',
      },
    },
    keychainServices: ['Brave Safe Storage'],
    methods: ROO_READER,
  },
  {
    id: 'comet',
    kind: 'chromium',
    name: 'Comet',
    dirs: {
      darwin: 'Library/Application Support/Comet',
      win32: { base: 'LOCALAPPDATA', path: 'Perplexity/Comet/User Data' },
    },
    keychainServices: ['Comet Safe Storage', 'Perplexity Safe Storage'],
    methods: ROO_READER,
  },
  {
    id: 'opera',
    kind: 'chromium',
    name: 'Opera',
    dirs: {
      darwin: 'Library/Application Support/com.operasoftware.Opera',
      win32: { base: 'APPDATA', path: 'Opera Software/Opera Stable' },
    },
    keychainServices: ['Opera Safe Storage'],
    methods: ROO_READER,
  },
]

/** The browser's data folder on this OS, or null when it isn't looked for. */
export function browserDataDir(
  browser: BrowserDefinition,
  context: {
    platform: NodeJS.Platform
    home: string
    env: Record<string, string | undefined>
  },
): string | null {
  if (context.platform === 'darwin') {
    return browser.dirs.darwin ? join(context.home, browser.dirs.darwin) : null
  }
  if (context.platform === 'win32' && browser.dirs.win32) {
    const { base, path } = browser.dirs.win32
    const fallback =
      base === 'LOCALAPPDATA'
        ? join(context.home, 'AppData', 'Local')
        : join(context.home, 'AppData', 'Roaming')
    return join(context.env[base]?.trim() || fallback, ...path.split('/'))
  }
  return null
}

/** The systems "Import from another browser" works on. */
export function isImportSupported(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32'
}

export function findBrowser(id: string): BrowserDefinition | undefined {
  return BROWSERS.find((browser) => browser.id === id)
}

/** Payload bounds: what one import reads from another browser. */
export const IMPORT_LIMITS = {
  /** Bookmarks plus folders read from one profile. */
  MAX_BOOKMARK_NODES: 50_000,
  MAX_BOOKMARK_DEPTH: 64,
  /** History can't keep visit dates, so only the most-visited recent pages. */
  MAX_HISTORY_ENTRIES: 1_000,
  HISTORY_DAYS: 90,
  MAX_URL_CHARS: 8_192,
  MAX_TITLE_CHARS: 1_024,
  /** How long a password CSV may sit on disk before it is deleted anyway. */
  PASSWORD_FILE_TTL_MS: 10 * 60 * 1000,
  /** Keychain prompts (and Windows' DPAPI helper) wait; give up after this. */
  KEYCHAIN_TIMEOUT_MS: 2 * 60 * 1000,
} as const
