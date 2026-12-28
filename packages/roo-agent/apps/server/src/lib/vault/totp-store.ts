/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Two-factor keys the user saved per site, for the opt-in `totp_fill` tool.
 *
 * One JSON file in the vault directory holds the on/off setting (off until
 * the user turns it on) and the entries; each key is sealed by SecretVault
 * and only ever leaves this module as a code typed into a page. Listing
 * returns sites and labels, never keys.
 *
 * A lost key can lock the user out of an account. So saves run one after
 * another, also between two open Roos, each reads the file again first, and a
 * file that cannot be read is never written over.
 */

import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock } from '../file-lock'
import { logger } from '../logger'
import {
  getSecretVault,
  KEY_ASIDE_PREFIX,
  type KeyProblem,
  type SecretVault,
  STORAGE_STATES_ASIDE_PREFIX,
  STORAGE_STATES_DIR,
  vaultDir,
  writePrivateFile,
} from './secret-vault'
import {
  base32Decode,
  type OtpAlgorithm,
  parseOtpKey,
  secondsRemaining,
  totp,
} from './totp'

export const TOTP_LIMITS = {
  MAX_ENTRIES: 200,
  MAX_SITE_CHARS: 253,
  MAX_LABEL_CHARS: 120,
  MAX_KEY_CHARS: 2_000,
} as const

interface StoredEntry {
  id: string
  site: string
  label?: string
  digits: number
  period: number
  algorithm: OtpAlgorithm
  createdAt: number
  lastUsedAt?: number
  sealedKey: string
}

interface StoredFile {
  enabled: boolean
  /** Entries this version does not understand are kept, never used. */
  entries: unknown[]
}

interface ReadFile extends StoredFile {
  damaged?: boolean
}

const FILE_NAME = 'totp.json'
const SET_ASIDE_PREFIX = `${FILE_NAME}.corrupt-`

const NO_KEYS: StoredFile = { enabled: false, entries: [] }

/** The content of the key file, or undefined when it is damaged. */
function parseStoredFile(text: string): StoredFile | undefined {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed?.entries) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isHealthyFile(path: string): boolean {
  try {
    return parseStoredFile(readFileSync(path, 'utf8')) !== undefined
  } catch {
    return false
  }
}

function hasRecords(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => name.endsWith('.json'))
  } catch {
    return false
  }
}

function isEntry(value: unknown): value is StoredEntry {
  const entry = value as StoredEntry | null
  return (
    typeof entry?.id === 'string' &&
    typeof entry.site === 'string' &&
    typeof entry.sealedKey === 'string'
  )
}

/** What the settings UI and the agent may see about an entry. */
export interface TotpEntryInfo {
  id: string
  site: string
  label?: string
  digits: number
  period: number
  createdAt: number
  lastUsedAt?: number
}

export interface TotpSettings {
  enabled: boolean
  entries: TotpEntryInfo[]
  /** Damaged key files that are still there, for the user to look after. */
  damagedFiles?: string[]
  /**
   * Files set aside when a new encryption key was made. They are healthy, but
   * only the lost key opens them.
   */
  lockedFiles?: string[]
  /** Set while the key to what is saved here cannot be used. */
  keyProblem?: KeyProblem
}

/**
 * The site a key belongs to: a bare host name, lower case, without "www.".
 * Accepts a URL or a host. Null when it is not a plausible host.
 */
export function normalizeSite(input: string): string | null {
  const trimmed = input.trim().toLowerCase()
  if (!trimmed || trimmed.length > TOTP_LIMITS.MAX_SITE_CHARS) return null
  let host = trimmed
  try {
    host = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
      .hostname
  } catch {
    return null
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '')
  if (!/^[a-z0-9.-]+$/.test(host) || !host.includes('.')) {
    return host === 'localhost' ? host : null
  }
  return host
}

/** Whether a page on `host` may receive codes saved for `site`. */
export function siteMatches(site: string, host: string): boolean {
  const page = host
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '')
  return page === site || page.endsWith(`.${site}`)
}

function info(entry: StoredEntry): TotpEntryInfo {
  return {
    id: entry.id,
    site: entry.site,
    digits: entry.digits,
    period: entry.period,
    createdAt: entry.createdAt,
    ...(entry.label && { label: entry.label }),
    ...(entry.lastUsedAt && { lastUsedAt: entry.lastUsedAt }),
  }
}

export class TotpStore {
  /** What was last read, for showing when the file is held for a moment. */
  private lastRead: ReadFile | undefined
  private readonly path: string

  constructor(
    dir: string,
    private readonly vault: SecretVault,
    private readonly now: () => number = Date.now,
    private readonly lockWaitMs?: number,
  ) {
    this.path = join(dir, FILE_NAME)
  }

  /** The file's text, or null when no key was ever saved. */
  private readText(): string | null {
    try {
      return readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      // On Windows another program can hold the file for a moment, which is
      // not the same as "no keys".
      throw new Error(
        'Your saved two-factor keys could not be read. Nothing was changed; try again in a moment.',
      )
    }
  }

  /** The keys to show or use; read each time, as another Roo may add some. */
  private load(): {
    enabled: boolean
    entries: StoredEntry[]
    damaged: boolean
  } {
    try {
      const text = this.readText()
      this.lastRead =
        text === null
          ? NO_KEYS
          : (parseStoredFile(text) ?? { ...NO_KEYS, damaged: true })
    } catch (error) {
      if (!this.lastRead) throw error
    }
    return {
      enabled: this.lastRead.enabled === true,
      entries: this.lastRead.entries.filter(isEntry),
      damaged: this.lastRead.damaged === true,
    }
  }

  /** Files that were set aside and not deleted by the user yet. */
  private setAsideFiles(): { damaged: string[]; locked: string[] } {
    const dir = dirname(this.path)
    const damaged: string[] = []
    const locked: string[] = []
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (
          name.startsWith(KEY_ASIDE_PREFIX) ||
          name.startsWith(STORAGE_STATES_ASIDE_PREFIX)
        ) {
          locked.push(path)
        } else if (name.startsWith(SET_ASIDE_PREFIX)) {
          // Set aside for its own damage, or healthy with a lost key.
          ;(isHealthyFile(path) ? locked : damaged).push(path)
        }
      }
    } catch {}
    return { damaged, locked }
  }

  /** The keys to change, straight from the file. Only while it is locked. */
  private async loadToChange(): Promise<StoredFile> {
    const text = this.readText()
    if (text === null) return NO_KEYS
    const file = parseStoredFile(text)
    if (file) return file
    // Keep the damaged file: its keys may still be recoverable by hand.
    const aside = join(dirname(this.path), SET_ASIDE_PREFIX + randomUUID())
    await rename(this.path, aside)
    logger.warn('Two-factor key file is damaged; set aside, starting empty')
    return NO_KEYS
  }

  /** Saves what `edit` makes of the file; nothing when it returns undefined. */
  private change(
    edit: (file: StoredFile) => StoredFile | undefined,
  ): Promise<void> {
    return withFileLock(
      this.path,
      async () => {
        const next = edit(await this.loadToChange())
        if (next) {
          await writePrivateFile(this.path, JSON.stringify(next, null, 2))
        }
      },
      this.lockWaitMs,
    )
  }

  /** Synchronous so the tool catalogue can leave the tool out when off. */
  isEnabled(): boolean {
    try {
      return this.load().enabled
    } catch {
      return false
    }
  }

  settings(): TotpSettings {
    const file = this.load()
    const { damaged, locked } = this.setAsideFiles()
    if (file.damaged) damaged.unshift(this.path)
    return {
      enabled: file.enabled,
      entries: file.entries.map(info),
      ...(damaged.length > 0 && { damagedFiles: damaged }),
      ...(locked.length > 0 && { lockedFiles: locked }),
    }
  }

  /**
   * The settings for the user to see. Entries whose encryption key is gone
   * cannot be used, so the key is named instead of listing them as saved.
   * Their file stays in place: once the key is back, so are they.
   */
  async checkedSettings(): Promise<TotpSettings> {
    const settings = this.settings()
    const states = join(dirname(this.path), STORAGE_STATES_DIR)
    if (settings.entries.length === 0 && !hasRecords(states)) return settings
    const keyProblem = await this.vault.keyProblem().catch(() => undefined)
    return keyProblem ? { ...settings, entries: [], keyProblem } : settings
  }

  async setEnabled(enabled: boolean): Promise<TotpSettings> {
    await this.change((file) => ({ ...file, enabled }))
    return this.checkedSettings()
  }

  async add(input: {
    site: string
    key: string
    label?: string
  }): Promise<TotpEntryInfo> {
    const site = normalizeSite(input.site)
    if (!site)
      throw new Error('Enter the site as a host name, like example.com.')
    if (input.key.length > TOTP_LIMITS.MAX_KEY_CHARS) {
      throw new Error('That setup key is too long.')
    }
    const parsed = parseOtpKey(input.key)
    const id = randomUUID()
    const label = (input.label ?? parsed.account ?? parsed.issuer ?? '')
      .trim()
      .slice(0, TOTP_LIMITS.MAX_LABEL_CHARS)
    const entry: StoredEntry = {
      id,
      site,
      digits: parsed.digits,
      period: parsed.period,
      algorithm: parsed.algorithm,
      createdAt: this.now(),
      sealedKey: await this.vault.seal(parsed.secret, `totp:${id}`),
      ...(label && { label }),
    }
    await this.change((file) => {
      if (file.entries.length >= TOTP_LIMITS.MAX_ENTRIES) {
        throw new Error(`At most ${TOTP_LIMITS.MAX_ENTRIES} two-factor keys.`)
      }
      return { ...file, entries: [...file.entries, entry] }
    })
    return info(entry)
  }

  async remove(id: string): Promise<boolean> {
    let removed = false
    await this.change((file) => {
      const entries = file.entries.filter(
        (entry) => !isEntry(entry) || entry.id !== id,
      )
      removed = entries.length < file.entries.length
      return removed ? { ...file, entries } : undefined
    })
    return removed
  }

  /** Entries whose site covers `host`, most specific site first. */
  entriesFor(host: string): TotpEntryInfo[] {
    return this.load()
      .entries.filter((entry) => siteMatches(entry.site, host))
      .sort((a, b) => b.site.length - a.site.length)
      .map(info)
  }

  /**
   * The current code for an entry. Callers type it into a page and drop it;
   * it is never returned to the model.
   */
  async currentCode(
    id: string,
  ): Promise<{ code: string; secondsLeft: number }> {
    const entry = this.load().entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error('That two-factor key no longer exists.')
    const secret = await this.vault.open(entry.sealedKey, `totp:${entry.id}`)
    await this.markUsed(id)
    // Read the clock last: saving can wait for another Roo.
    const time = this.now()
    const code = totp(base32Decode(secret), time, entry)
    return { code, secondsLeft: secondsRemaining(time, entry.period) }
  }

  /** Only a note for the settings page, so a failure must not cost the code. */
  private async markUsed(id: string): Promise<void> {
    const lastUsedAt = this.now()
    try {
      await this.change((file) => ({
        ...file,
        entries: file.entries.map((entry) =>
          isEntry(entry) && entry.id === id ? { ...entry, lastUsedAt } : entry,
        ),
      }))
    } catch (error) {
      logger.warn('Could not note when a two-factor key was used', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

let defaultStore: TotpStore | undefined

export function getTotpStore(): TotpStore {
  defaultStore ??= new TotpStore(vaultDir(), getSecretVault())
  return defaultStore
}
