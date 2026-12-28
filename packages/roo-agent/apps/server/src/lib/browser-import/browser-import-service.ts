/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Entry point for "Import from another browser" (settings page →
 * /browser-import → here). It finds browser profiles on this Mac or PC and reads
 * the data types Roo imports itself (see `methods` in browsers.ts); the
 * extension writes bookmarks and history through chrome.bookmarks and
 * chrome.history. Passwords never cross HTTP: they are decrypted in memory
 * and written to a private CSV file whose path is returned.
 *
 * Every call re-detects profiles and looks the requested source up by id,
 * so a client can't steer a reader at an arbitrary path.
 */

import { homedir } from 'node:os'
import { OwnerOnlyError } from '@roo/shared/windows-owner-only'
import {
  BROWSERS,
  type BrowserDefinition,
  browserDataDir,
  type ChromiumBrowser,
  IMPORT_DATA_TYPES,
  type ImportDataType,
} from './browsers'
import {
  type ChromiumProfile,
  decryptLoginRows,
  detectChromiumProfiles,
  readChromiumBookmarks,
  readChromiumHistory,
  readChromiumLoginRows,
} from './chromium'
import {
  decryptChromiumValue,
  decryptChromiumValueWindows,
  deriveChromiumKey,
} from './chromium-crypto'
import { FileInUseError, ImportAccessError, isPermissionError } from './files'
import { type KeychainReader, readKeychainSecret } from './keychain'
import { type PasswordExport, PasswordExportFiles } from './password-csv'
import {
  detectSafari,
  readSafariBookmarks,
  readSafariHistory,
  type SafariProfile,
} from './safari'
import type {
  ImportedBookmark,
  ImportedHistoryEntry,
  ImportSource,
} from './types'
import {
  type DpapiUnprotect,
  readWindowsChromiumKey,
  unprotectWithDpapi,
} from './windows-key'

/** A request the service refuses; the route maps it to a 4xx. */
export class BrowserImportError extends Error {
  constructor(
    readonly code:
      | 'unknown-source'
      | 'not-imported-here'
      | 'keychain-denied'
      | 'no-passwords'
      | 'browser-running'
      | 'passwords-protected'
      | 'not-private',
    message: string,
  ) {
    super(message)
  }
}

export interface BrowserImportServiceDeps {
  home?: string
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  keychain?: KeychainReader
  dpapi?: DpapiUnprotect
  passwordFiles?: PasswordExportFiles
}

type ResolvedSource =
  | {
      source: ImportSource
      browser: ChromiumBrowser
      profile: ChromiumProfile
      /** The browser's data folder, which holds Local State. */
      root: string
    }
  | {
      source: ImportSource
      browser: BrowserDefinition & { kind: 'safari' }
      profile: SafariProfile
    }

export interface PasswordExportResult extends PasswordExport {
  count: number
  skipped: number
}

export class BrowserImportService {
  private readonly home: string
  private readonly platform: NodeJS.Platform
  private readonly env: Record<string, string | undefined>
  private readonly keychain: KeychainReader
  private readonly dpapi: DpapiUnprotect
  readonly passwordFiles: PasswordExportFiles

  constructor(deps: BrowserImportServiceDeps = {}) {
    this.home = deps.home ?? homedir()
    this.platform = deps.platform ?? process.platform
    this.env = deps.env ?? process.env
    this.keychain = deps.keychain ?? readKeychainSecret
    this.dpapi = deps.dpapi ?? unprotectWithDpapi
    this.passwordFiles = deps.passwordFiles ?? new PasswordExportFiles()
  }

  async listSources(): Promise<ImportSource[]> {
    const resolved = await Promise.all(
      BROWSERS.map((browser) => this.detect(browser)),
    )
    return resolved.flat().map((entry) => entry.source)
  }

  async readBookmarks(sourceId: string): Promise<ImportedBookmark[]> {
    const resolved = await this.resolve(sourceId, 'bookmarks')
    return resolved.browser.kind === 'safari'
      ? readSafariBookmarks(resolved.profile as SafariProfile)
      : readChromiumBookmarks(resolved.profile as ChromiumProfile)
  }

  async readHistory(sourceId: string): Promise<ImportedHistoryEntry[]> {
    const resolved = await this.resolve(sourceId, 'history')
    return this.whileClosed(resolved.source.browserName, () =>
      resolved.browser.kind === 'safari'
        ? readSafariHistory(resolved.profile as SafariProfile)
        : readChromiumHistory(resolved.profile as ChromiumProfile),
    )
  }

  /** Turns "the other browser holds its files open" into a plain request. */
  private async whileClosed<T>(
    browserName: string,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read()
    } catch (error) {
      if (error instanceof OwnerOnlyError) {
        throw new BrowserImportError(
          'not-private',
          `Windows couldn't keep Roo's copy of ${browserName}'s files private to you, so Roo did not import them.`,
        )
      }
      if (!(error instanceof FileInUseError)) throw error
      throw new BrowserImportError(
        'browser-running',
        `${browserName} is open and holding its files. Close ${browserName}, then try again.`,
      )
    }
  }

  /**
   * Decrypts the profile's saved logins and writes them to a CSV for the
   * password manager. Tries each Keychain service name until one decrypts.
   */
  async exportPasswords(sourceId: string): Promise<PasswordExportResult> {
    const resolved = await this.resolve(sourceId, 'passwords')
    if (resolved.browser.kind !== 'chromium') {
      throw new BrowserImportError(
        'not-imported-here',
        'Roo cannot read these passwords.',
      )
    }
    const { browser } = resolved
    const rows = await this.whileClosed(browser.name, () =>
      readChromiumLoginRows(resolved.profile as ChromiumProfile),
    )
    if (rows.length === 0) {
      throw new BrowserImportError(
        'no-passwords',
        `${browser.name} has no saved passwords here.`,
      )
    }
    if (
      !rows.some((row) => row.password_value && row.password_value.length > 0)
    ) {
      throw new BrowserImportError(
        'no-passwords',
        `${browser.name} has no saved website passwords to import.`,
      )
    }

    if (this.platform === 'win32' && 'root' in resolved) {
      return this.exportWindowsPasswords(browser, resolved.root, rows)
    }

    let foundKey = false
    for (const service of browser.keychainServices) {
      const secret = await this.keychain(service)
      if (!secret) continue
      foundKey = true
      const key = deriveChromiumKey(secret)
      const result = decryptLoginRows(rows, (value) =>
        decryptChromiumValue(value, key),
      )
      if (result.decrypted === 0) continue
      return this.writeLogins(browser, result)
    }
    throw new BrowserImportError(
      'keychain-denied',
      foundKey
        ? `Roo couldn't unlock ${browser.name}'s passwords with the key in your Keychain.`
        : `macOS didn't give Roo ${browser.name}'s password key. Try again and choose Allow when macOS asks.`,
    )
  }

  /** Windows: the key is in Local State, sealed for this Windows user. */
  private async exportWindowsPasswords(
    browser: ChromiumBrowser,
    root: string,
    rows: Awaited<ReturnType<typeof readChromiumLoginRows>>,
  ): Promise<PasswordExportResult> {
    const key = await readWindowsChromiumKey(root, this.dpapi)
    const result = key
      ? decryptLoginRows(rows, (value) =>
          decryptChromiumValueWindows(value, key),
        )
      : null
    if (result && result.decrypted > 0) return this.writeLogins(browser, result)
    if (result && result.appBound > 0) {
      throw new BrowserImportError(
        'passwords-protected',
        `${browser.name} locks its saved passwords so only ${browser.name} can read them. In ${browser.name}, open its password settings and choose Export passwords, then import that file on chrome://password-manager/settings in Roo and delete it.`,
      )
    }
    throw new BrowserImportError(
      'keychain-denied',
      `Windows didn't give Roo the key to ${browser.name}'s saved passwords.`,
    )
  }

  private async writeLogins(
    browser: ChromiumBrowser,
    result: ReturnType<typeof decryptLoginRows>,
  ): Promise<PasswordExportResult> {
    if (result.logins.length === 0) {
      throw new BrowserImportError(
        'no-passwords',
        `${browser.name} has no saved website passwords to import.`,
      )
    }
    const written = await this.passwordFiles
      .write(browser.name, result.logins)
      .catch((error) => {
        if (!(error instanceof OwnerOnlyError)) throw error
        throw new BrowserImportError(
          'not-private',
          `Windows couldn't keep the file with ${browser.name}'s passwords private to you, so Roo did not write it. No passwords were imported.`,
        )
      })
    return {
      ...written,
      count: result.logins.length,
      skipped: result.skipped,
    }
  }

  private async resolve(
    sourceId: string,
    type: ImportDataType,
  ): Promise<ResolvedSource> {
    const browserId = sourceId.split(':', 1)[0]
    const browser = BROWSERS.find((candidate) => candidate.id === browserId)
    const match = browser
      ? (await this.detect(browser)).find(
          (entry) => entry.source.id === sourceId,
        )
      : undefined
    if (!match) {
      throw new BrowserImportError(
        'unknown-source',
        'That browser profile is no longer here.',
      )
    }
    if (match.source.accessProblem) {
      throw new ImportAccessError(
        match.source.accessProblem,
        `${this.platform === 'win32' ? 'Windows' : 'macOS'} didn't let Roo read ${match.source.browserName}.`,
      )
    }
    if (
      match.source.data[type].method !== 'roo' ||
      !match.source.data[type].available
    ) {
      throw new BrowserImportError(
        'not-imported-here',
        `Roo doesn't import ${type} from ${match.source.browserName} this way.`,
      )
    }
    return match
  }

  private async detect(browser: BrowserDefinition): Promise<ResolvedSource[]> {
    const root = browserDataDir(browser, {
      platform: this.platform,
      home: this.home,
      env: this.env,
    })
    if (!root) return []
    if (browser.kind === 'safari') {
      try {
        const profile = await detectSafari(root)
        if (!profile) return []
        return [
          {
            browser,
            profile,
            source: makeSource(browser, 'default', 'Safari', false, {
              bookmarks: profile.bookmarks,
              history: profile.history,
              passwords: true,
            }),
          },
        ]
      } catch (error) {
        if (!(error instanceof ImportAccessError)) throw error
        // Without Full Disk Access Roo can't even see whether Safari has
        // data, so it is listed with the problem for the page to explain.
        return [
          {
            browser,
            profile: { dir: root, bookmarks: false, history: false },
            source: {
              ...makeSource(browser, 'default', 'Safari', false, {
                bookmarks: true,
                history: true,
                passwords: true,
              }),
              accessProblem: error.problem,
            },
          },
        ]
      }
    }

    let profiles: ChromiumProfile[]
    try {
      profiles = await detectChromiumProfiles(root)
    } catch (error) {
      if (!isPermissionError(error)) throw error
      const blocked = makeSource(browser, '.', 'Default', false, {
        bookmarks: true,
        history: true,
        passwords: true,
      })
      return [
        {
          browser,
          root,
          profile: {
            id: '.',
            name: 'Default',
            dir: root,
            bookmarks: false,
            history: false,
            passwords: false,
          },
          source: { ...blocked, accessProblem: 'permission-denied' },
        },
      ]
    }
    const several = profiles.length > 1
    const nameCounts = new Map<string, number>()
    for (const profile of profiles) {
      nameCounts.set(profile.name, (nameCounts.get(profile.name) ?? 0) + 1)
    }
    const seenNames = new Map<string, number>()
    return profiles.map((profile) => {
      let profileName = profile.name
      if ((nameCounts.get(profileName) ?? 0) > 1) {
        const seen = seenNames.get(profileName) ?? 0
        seenNames.set(profileName, seen + 1)
        // The first keeps the old folder title, so a folder imported earlier
        // is reused; the next ones are named by their profile folder.
        if (seen > 0) {
          profileName = `${profileName} (${profile.id})`
          // Another profile may have been given that very name.
          while (nameCounts.has(profileName))
            profileName = `${profileName} (${profile.id})`
        }
      }
      return {
        browser,
        root,
        profile,
        source: {
          ...makeSource(browser, profile.id, profileName, several, profile),
          ...(profileName !== profile.name && {
            earlierFolderTitle: folderTitle(browser, profile.name),
          }),
        },
      }
    })
  }
}

const folderTitle = (browser: BrowserDefinition, profileName?: string) =>
  `Imported from ${browser.name}${profileName ? ` (${profileName})` : ''}`

function makeSource(
  browser: BrowserDefinition,
  profileId: string,
  profileName: string,
  nameTheProfile: boolean,
  available: Record<ImportDataType, boolean>,
): ImportSource {
  const data = Object.fromEntries(
    IMPORT_DATA_TYPES.map((type) => [
      type,
      { available: available[type], method: browser.methods[type] },
    ]),
  ) as ImportSource['data']
  return {
    id: `${browser.id}:${profileId}`,
    browser: browser.id,
    browserName: browser.name,
    profileId,
    profileName,
    importFolderTitle: nameTheProfile
      ? folderTitle(browser, profileName)
      : folderTitle(browser),
    data,
  }
}
