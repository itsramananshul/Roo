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
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getSecretVault,
  type SecretVault,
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
  entries: StoredEntry[]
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
  private cache: StoredFile | undefined
  private readonly path: string

  constructor(
    dir: string,
    private readonly vault: SecretVault,
    private readonly now: () => number = Date.now,
  ) {
    this.path = join(dir, 'totp.json')
  }

  private load(): StoredFile {
    if (this.cache) return this.cache
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as StoredFile
      this.cache = {
        enabled: parsed.enabled === true,
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      }
    } catch {
      this.cache = { enabled: false, entries: [] }
    }
    return this.cache
  }

  private async save(next: StoredFile): Promise<void> {
    await writePrivateFile(this.path, JSON.stringify(next, null, 2))
    this.cache = next
  }

  /** Synchronous so the tool catalogue can leave the tool out when off. */
  isEnabled(): boolean {
    return this.load().enabled
  }

  settings(): TotpSettings {
    const file = this.load()
    return { enabled: file.enabled, entries: file.entries.map(info) }
  }

  async setEnabled(enabled: boolean): Promise<TotpSettings> {
    await this.save({ ...this.load(), enabled })
    return this.settings()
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
    const file = this.load()
    if (file.entries.length >= TOTP_LIMITS.MAX_ENTRIES) {
      throw new Error(`At most ${TOTP_LIMITS.MAX_ENTRIES} two-factor keys.`)
    }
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
    await this.save({ ...file, entries: [...file.entries, entry] })
    return info(entry)
  }

  async remove(id: string): Promise<boolean> {
    const file = this.load()
    const entries = file.entries.filter((entry) => entry.id !== id)
    if (entries.length === file.entries.length) return false
    await this.save({ ...file, entries })
    return true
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
    const file = this.load()
    const entry = file.entries.find((candidate) => candidate.id === id)
    if (!entry) throw new Error('That two-factor key no longer exists.')
    const secret = await this.vault.open(entry.sealedKey, `totp:${entry.id}`)
    const time = this.now()
    const code = totp(base32Decode(secret), time, entry)
    entry.lastUsedAt = time
    await this.save(file)
    return { code, secondsLeft: secondsRemaining(time, entry.period) }
  }
}

let defaultStore: TotpStore | undefined

export function getTotpStore(): TotpStore {
  defaultStore ??= new TotpStore(vaultDir(), getSecretVault())
  return defaultStore
}
