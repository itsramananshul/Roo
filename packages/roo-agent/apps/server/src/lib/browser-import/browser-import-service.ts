/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Entry point for "Import from another browser" (settings page →
 * /browser-import → here). It finds browser profiles on this Mac and reads
 * the data types Roo imports itself (see `methods` in browsers.ts); the
 * extension writes bookmarks and history through chrome.bookmarks and
 * chrome.history. Passwords never cross HTTP: they are decrypted in memory
 * and written to a private CSV file whose path is returned.
 *
 * Every call re-detects profiles and looks the requested source up by id,
 * so a client can't steer a reader at an arbitrary path.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  BROWSERS,
  type BrowserDefinition,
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
import { deriveChromiumKey } from './chromium-crypto'
import { ImportAccessError, isPermissionError } from './files'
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

/** A request the service refuses; the route maps it to a 4xx. */
export class BrowserImportError extends Error {
  constructor(
    readonly code:
      | 'unknown-source'
      | 'not-imported-here'
      | 'keychain-denied'
      | 'no-passwords',
    message: string,
  ) {
    super(message)
  }
}

export interface BrowserImportServiceDeps {
  home?: string
  keychain?: KeychainReader
  passwordFiles?: PasswordExportFiles
}

type ResolvedSource =
  | { source: ImportSource; browser: ChromiumBrowser; profile: ChromiumProfile }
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
  private readonly keychain: KeychainReader
  readonly passwordFiles: PasswordExportFiles

  constructor(deps: BrowserImportServiceDeps = {}) {
    this.home = deps.home ?? homedir()
    this.keychain = deps.keychain ?? readKeychainSecret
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
    return resolved.browser.kind === 'safari'
      ? readSafariHistory(resolved.profile as SafariProfile)
      : readChromiumHistory(resolved.profile as ChromiumProfile)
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
    const rows = await readChromiumLoginRows(
      resolved.profile as ChromiumProfile,
    )
    if (rows.length === 0) {
      throw new BrowserImportError(
        'no-passwords',
        `${browser.name} has no saved passwords here.`,
      )
    }

    let foundKey = false
    for (const service of browser.keychainServices) {
      const secret = await this.keychain(service)
      if (!secret) continue
      foundKey = true
      const result = decryptLoginRows(rows, deriveChromiumKey(secret))
      if (result.decrypted === 0) continue
      if (result.logins.length === 0) {
        throw new BrowserImportError(
          'no-passwords',
          `${browser.name} has no saved website passwords to import.`,
        )
      }
      const written = await this.passwordFiles.write(
        browser.name,
        result.logins,
      )
      return {
        ...written,
        count: result.logins.length,
        skipped: result.skipped,
      }
    }
    throw new BrowserImportError(
      'keychain-denied',
      foundKey
        ? `Roo couldn't unlock ${browser.name}'s passwords with the key in your Keychain.`
        : `macOS didn't give Roo ${browser.name}'s password key. Try again and choose Allow when macOS asks.`,
    )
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
        `macOS didn't let Roo read ${match.source.browserName}.`,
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
    const root = join(this.home, browser.dir)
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
    return profiles.map((profile) => ({
      browser,
      profile,
      source: makeSource(browser, profile.id, profile.name, several, profile),
    }))
  }
}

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
      ? `Imported from ${browser.name} (${profileName})`
      : `Imported from ${browser.name}`,
    data,
  }
}
