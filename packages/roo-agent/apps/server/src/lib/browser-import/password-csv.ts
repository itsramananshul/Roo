/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The short-lived CSV files that carry decrypted passwords into Roo's
 * password manager. Extensions can't write saved passwords, so the user
 * picks the file under "Import passwords" on chrome://password-manager/settings.
 *
 * Lifecycle: written 0600 inside a fresh 0700 folder in the per-user temp
 * directory; removed when the user clicks Done, after a TTL, and, for a
 * server that stopped in between, by `sweepLeftovers()` on the next start.
 * This is the only place decrypted passwords touch the disk.
 */

import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IMPORT_LIMITS } from './browsers'
import type { ImportedLogin } from './types'

const DIR_PREFIX = 'roo-password-import-'
const HEADER = 'name,url,username,password,note'

/**
 * Chromium's CSV importer rejects files over 150 KiB or 3000 rows
 * (password_manager/core/browser/import), so bigger exports are split.
 */
const MAX_FILE_BYTES = 145 * 1024
const MAX_ROWS_PER_FILE = 3000

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function loginName(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/** Builds one or more CSV bodies in Chrome's import format. */
export function buildPasswordCsvFiles(logins: ImportedLogin[]): string[] {
  const files: string[] = []
  let rows: string[] = []
  let bytes = Buffer.byteLength(`${HEADER}\n`)
  const flush = () => {
    if (rows.length) files.push(`${HEADER}\n${rows.join('\n')}\n`)
    rows = []
    bytes = Buffer.byteLength(`${HEADER}\n`)
  }
  for (const login of logins) {
    const row = [
      loginName(login.url),
      login.url,
      login.username,
      login.password,
      '',
    ]
      .map(csvField)
      .join(',')
    const rowBytes = Buffer.byteLength(`${row}\n`)
    if (rowBytes + Buffer.byteLength(`${HEADER}\n`) > MAX_FILE_BYTES) continue
    if (rows.length >= MAX_ROWS_PER_FILE || bytes + rowBytes > MAX_FILE_BYTES) {
      flush()
    }
    rows.push(row)
    bytes += rowBytes
  }
  flush()
  return files
}

export interface PasswordExport {
  directory: string
  files: string[]
  expiresAt: number
}

export class PasswordExportFiles {
  private readonly exports = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly baseDir: string = tmpdir(),
    private readonly ttlMs: number = IMPORT_LIMITS.PASSWORD_FILE_TTL_MS,
  ) {}

  async write(
    browserName: string,
    logins: ImportedLogin[],
  ): Promise<PasswordExport> {
    const bodies = buildPasswordCsvFiles(logins)
    // mkdtemp creates the folder 0700: only this user can list or open it.
    const directory = await mkdtemp(join(this.baseDir, DIR_PREFIX))
    const files: string[] = []
    try {
      for (const [index, body] of bodies.entries()) {
        const part =
          bodies.length > 1 ? ` (part ${index + 1} of ${bodies.length})` : ''
        const file = join(
          directory,
          `Passwords from ${safeName(browserName)}${part}.csv`,
        )
        await writeFile(file, body, { mode: 0o600, flag: 'wx' })
        files.push(file)
      }
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
    const timer = setTimeout(() => void this.remove(directory), this.ttlMs)
    timer.unref?.()
    this.exports.set(directory, timer)
    return { directory, files, expiresAt: Date.now() + this.ttlMs }
  }

  /** Deletes every export this server wrote. Returns how many folders went. */
  async clear(): Promise<number> {
    const directories = [...this.exports.keys()]
    await Promise.all(directories.map((directory) => this.remove(directory)))
    return directories.length
  }

  /** Removes export folders a previous server run left behind. */
  async sweepLeftovers(): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(this.baseDir)
    } catch {
      return
    }
    await Promise.all(
      entries
        .filter((entry) => entry.startsWith(DIR_PREFIX))
        .filter((entry) => !this.exports.has(join(this.baseDir, entry)))
        .map((entry) =>
          rm(join(this.baseDir, entry), { recursive: true, force: true }),
        ),
    )
  }

  private async remove(directory: string): Promise<void> {
    const timer = this.exports.get(directory)
    if (timer) clearTimeout(timer)
    this.exports.delete(directory)
    await rm(directory, { recursive: true, force: true })
  }
}

function safeName(value: string): string {
  return value.replace(/[^\w .-]/g, '').trim() || 'browser'
}
