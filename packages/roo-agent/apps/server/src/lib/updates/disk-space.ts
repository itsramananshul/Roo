/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Free disk space for a Windows update. Setup keeps the installed version until
 * the new one is complete, so for a while both are on the disk.
 */

import type { Dirent } from 'node:fs'
import { readdir, stat, statfs } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'

const MB = 1024 * 1024
/** Setup keeps the same reserve (versions.iss). */
const RESERVE_BYTES = 100 * MB

/** Free bytes for this user on the drive of `path`, or null when unknown. */
export async function freeDiskBytes(path: string): Promise<number | null> {
  try {
    const info = await statfs(path)
    return info.bavail * info.bsize
  } catch {
    // The updates folder does not exist before the first download.
    const parent = dirname(path)
    return parent === path ? null : freeDiskBytes(parent)
  }
}

async function folderBytes(folder: string): Promise<number> {
  let entries: Dirent[]
  try {
    entries = await readdir(folder, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) total += await folderBytes(path)
    else if (entry.isFile())
      total += await stat(path).then(
        (info) => info.size,
        () => 0,
      )
  }
  return total
}

/**
 * What is missing for downloading `downloadBytes` to `updatesDir` and then
 * updating `installDir`, as a message for the user; null when there is enough.
 * The new version is taken to be as large as the installed one.
 */
export async function missingSpaceMessage(options: {
  downloadBytes: number
  updatesDir: string
  installDir: string
  freeBytes?: (path: string) => Promise<number | null>
}): Promise<string | null> {
  const { downloadBytes, updatesDir, installDir } = options
  const sizes = await Promise.all(
    ['browser', 'server', 'extension'].map((name) =>
      folderBytes(join(installDir, name)),
    ),
  )
  const drive = (path: string) =>
    win32.parse(win32.resolve(path)).root.replace(/\\$/, '').toUpperCase()
  const needed = new Map([
    [drive(installDir), sizes.reduce((a, b) => a + b, RESERVE_BYTES)],
  ])
  if (downloadBytes > 0) {
    const name = drive(updatesDir)
    needed.set(name, (needed.get(name) ?? 0) + downloadBytes)
  }
  for (const [name, bytes] of needed) {
    const path = name === drive(installDir) ? installDir : updatesDir
    const free = await (options.freeBytes ?? freeDiskBytes)(path)
    if (free === null || free >= bytes) continue
    const neededMb = Math.ceil(bytes / MB)
    const freeMb = Math.floor(free / MB)
    return `Not enough free space on drive ${name}. The update needs ${neededMb} MB, and ${freeMb} MB is free. Free up another ${neededMb - freeMb} MB, then try again.`
  }
  return null
}
