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
 * Lifecycle: written into a fresh folder in the temp directory, both only for
 * this user (0600 and 0700; on Windows also the system and administrators, and
 * not written at all if that can't be set); removed when the user clicks Done,
 * after a TTL, and, for a server that stopped in between, by
 * `sweepLeftovers()` on the next start. Windows can't delete a file another
 * program has open, so a file that stays is tried again after another TTL and
 * on Done. The folders themselves are the list of what is left, so every later
 * start finds them again. Only files Roo wrote are deleted; a folder goes once
 * it is empty. A folder's name holds the number of the process that made it, so
 * one open Roo leaves the current export of another alone.
 * This is the only place decrypted passwords touch the disk.
 */

import { randomBytes } from 'node:crypto'
import type { Dirent } from 'node:fs'
import {
  lstat,
  mkdtemp,
  readdir,
  rmdir,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createOwnerOnlyFolder,
  writeOwnerOnlyFile,
} from '../windows-owner-only'
import { BROWSERS, IMPORT_LIMITS } from './browsers'
import type { ImportedLogin } from './types'

const DIR_PREFIX = 'roo-password-import-'
/** Prefix, process number (not in older versions), six from mkdtemp. */
const DIR_PATTERN = /^roo-password-import-(?:(\d+)-)?[A-Za-z0-9]{6}$/
const FILE_PATTERN = /^Passwords from (.+?)(?: \(part \d+ of \d+\))?\.csv$/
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
  /** Files still to delete, by folder, each with the timer that does it. */
  private readonly exports = new Map<
    string,
    { files: string[]; timer: ReturnType<typeof setTimeout> }
  >()
  private nextSweep: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly baseDir: string = tmpdir(),
    private readonly ttlMs: number = IMPORT_LIMITS.PASSWORD_FILE_TTL_MS,
    private readonly deleteFile: (path: string) => Promise<void> = unlink,
    private readonly makeFolder: (
      prefix: string,
    ) => Promise<string> = privateFolder,
  ) {}

  async write(
    browserName: string,
    logins: ImportedLogin[],
  ): Promise<PasswordExport> {
    const bodies = buildPasswordCsvFiles(logins)
    const directory = await this.makeFolder(
      join(this.baseDir, `${DIR_PREFIX}${process.pid}-`),
    )
    const files: string[] = []
    try {
      for (const [index, body] of bodies.entries()) {
        const part =
          bodies.length > 1 ? ` (part ${index + 1} of ${bodies.length})` : ''
        const file = join(
          directory,
          `Passwords from ${safeName(browserName)}${part}.csv`,
        )
        files.push(file)
        await writePrivately(file, body)
      }
    } catch (error) {
      await this.remove(directory, files).catch(() => {})
      throw error
    }
    this.expireLater(directory, files)
    return { directory, files, expiresAt: Date.now() + this.ttlMs }
  }

  /** Deletes every export this server wrote. Returns how many folders went. */
  async clear(): Promise<number> {
    const left = [...this.exports]
    const results = await Promise.allSettled(
      left.map(([directory, { files }]) => this.remove(directory, files)),
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
    return left.length
  }

  /**
   * Removes export folders a previous server run left behind. What another
   * open Roo may still need is looked at again after a TTL.
   */
  async sweepLeftovers(): Promise<void> {
    const entries = await list(this.baseDir)
    let lookAgain = false
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && DIR_PATTERN.test(entry.name))
        .map((entry) => join(this.baseDir, entry.name))
        .filter((directory) => !this.exports.has(directory))
        .map(async (directory) => {
          const files = (await list(directory))
            .filter((entry) => entry.isFile() && isExportName(entry.name))
            .map((entry) => join(directory, entry.name))
          if (await this.neededElsewhere(directory, files)) {
            lookAgain = true
            return
          }
          await this.remove(directory, files).catch(() => {})
        }),
    )
    if (!lookAgain) return
    clearTimeout(this.nextSweep)
    this.nextSweep = setTimeout(() => void this.sweepLeftovers(), this.ttlMs)
    this.nextSweep.unref?.()
  }

  /** Whether another open Roo may have made this export and not be done. */
  private async neededElsewhere(
    directory: string,
    files: string[],
  ): Promise<boolean> {
    const pid = Number(DIR_PATTERN.exec(basename(directory))?.[1])
    // This process knows its own exports, so its number is a reused one.
    if (pid === process.pid || (pid && hasEnded(pid))) return false
    // The number may be another program's by now, so age decides in the end.
    const dated = files.length > 0 ? files : [directory]
    const written = await Promise.all(
      dated.map((path) =>
        lstat(path).then(
          (info) => info.mtimeMs,
          () => 0,
        ),
      ),
    )
    const now = new Date()
    const age = now.getTime() - Math.max(...written)
    if (age < 0) {
      // The clock was set back since, so the age is unknown: it counts from now.
      await Promise.all(
        dated.map((path) => utimes(path, now, now).catch(() => {})),
      )
    }
    return age < this.ttlMs
  }

  private expireLater(directory: string, files: string[]): void {
    clearTimeout(this.exports.get(directory)?.timer)
    const timer = setTimeout(
      () => void this.remove(directory, files).catch(() => {}),
      this.ttlMs,
    )
    timer.unref?.()
    this.exports.set(directory, { files, timer })
  }

  /** Deletes an export; what could not be deleted is tried again later. */
  private async remove(directory: string, files: string[]): Promise<void> {
    const left: string[] = []
    let failure: unknown
    for (const file of files) {
      try {
        await this.deleteFile(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        left.push(file)
        failure = error
      }
    }
    if (left.length > 0) {
      this.expireLater(directory, left)
      throw failure
    }
    clearTimeout(this.exports.get(directory)?.timer)
    this.exports.delete(directory)
    // Stays when the user keeps something of their own in it.
    await rmdir(directory).catch(() => {})
  }
}

/** Creates a folder that starts with `prefix` and only this user can open. */
async function privateFolder(prefix: string): Promise<string> {
  // On Windows mkdtemp takes over whoever the temp folder lets in.
  if (process.platform !== 'win32') return mkdtemp(prefix)
  const directory = `${prefix}${randomBytes(3).toString('hex')}`
  createOwnerOnlyFolder(directory)
  return directory
}

async function writePrivately(path: string, content: string): Promise<void> {
  if (process.platform === 'win32') writeOwnerOnlyFile(path, content)
  else await writeFile(path, content, { mode: 0o600, flag: 'wx' })
}

/** Whether a process has ended; any doubt counts as still running. */
function hasEnded(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function list(directory: string): Promise<Dirent[]> {
  return readdir(directory, { withFileTypes: true }).catch(() => [])
}

/** Whether Roo gives this name to an export; a copy of one is the user's. */
function isExportName(name: string): boolean {
  const browserName = FILE_PATTERN.exec(name)?.[1]
  return BROWSERS.some((browser) => safeName(browser.name) === browserName)
}

function safeName(value: string): string {
  return value.replace(/[^\w .-]/g, '').trim() || 'browser'
}
