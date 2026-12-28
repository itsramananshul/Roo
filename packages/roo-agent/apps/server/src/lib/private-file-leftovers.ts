/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A server stopped between writing a private file's temporary copy and
 * renaming it leaves that copy behind. This removes such copies when a server
 * starts, and the temporary folders it was still using.
 *
 * Only copies of the files named here are removed, only directly beside them,
 * and only once the process that wrote them is gone: another server or profile
 * may be saving in the same folder.
 */

import { lstat, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEMPORARY_FOLDER_PATTERN } from '@roo/shared/private-folder'
import { getDataDir } from './data-dir'
import { logger } from './logger'
import { PRIVATE_TEMP_PATTERN } from './vault/secret-vault'

/** A save takes about 2 s at most, so a copy this old is not in use. */
const MIN_AGE_MS = 60_000

/** No recording, page or computation takes this long. */
const FOLDER_MAX_AGE_MS = 24 * 60 * 60_000

/** What `writePrivateFile` writes, by folder below the data directory. */
const PRIVATE_FILES: [folder: string, file: RegExp][] = [
  [
    '',
    /^(klavis-api-key|klavis-connected-apps\.json|server\.json|action-ledger\.json)$/,
  ],
  ['incognito', /^[\w-]{1,100}\.json$/],
  ['site-apis', /^[a-z0-9.-]{1,253}\.json$/],
  ['vault', /^(vault\.key|totp\.json)$/],
  [join('vault', 'storage-states'), /^[0-9a-f-]{36}\.json$/],
]

/** Whether a process has ended; any doubt counts as still running. */
function hasEnded(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** Never throws: a copy that cannot be removed is left for the next start. */
export async function removePrivateFileLeftovers({
  dataDir = getDataDir(),
  remove = (path: string) => rm(path, { force: true }),
}: {
  dataDir?: string
  remove?: (path: string) => Promise<void>
} = {}): Promise<void> {
  let removed = 0
  let failed = 0
  for (const [folder, file] of PRIVATE_FILES) {
    const dir = join(dataDir, folder)
    for (const name of await readdir(dir).catch(() => [])) {
      const [, original, pid] = PRIVATE_TEMP_PATTERN.exec(name) ?? []
      if (!original || !file.test(original)) continue
      try {
        const info = await lstat(join(dir, name))
        if (!info.isFile() || Date.now() - info.mtimeMs < MIN_AGE_MS) continue
        if (!hasEnded(Number(pid))) continue
        await remove(join(dir, name))
        removed++
      } catch {
        failed++
      }
    }
  }
  if (removed > 0 || failed > 0) {
    logger.info('Removed temporary copies left by a stopped server', {
      removed,
      failed,
    })
  }
}

/** Whether whoever made a temporary folder may still be using it. */
function folderInUse(pid: number | undefined, changedMs: number): boolean {
  if (pid === process.pid) return changedMs >= performance.timeOrigin
  if (pid && hasEnded(pid)) return false
  // An older version, another open Roo, or a number given out again since.
  return Date.now() - changedMs < FOLDER_MAX_AGE_MS
}

/**
 * Removes the temporary folders of a stopped server: they can hold a copy of
 * another browser's history and passwords, a recording or a document. Links
 * are not followed. Never throws: what cannot be removed is left for the next
 * start.
 */
export async function removeTemporaryFolderLeftovers({
  remove = (path: string) => rm(path, { recursive: true, force: true }),
}: {
  remove?: (path: string) => Promise<void>
} = {}): Promise<void> {
  let removed = 0
  let failed = 0
  const base = tmpdir()
  for (const name of await readdir(base).catch(() => [])) {
    const match = TEMPORARY_FOLDER_PATTERN.exec(name)
    if (!match) continue
    const path = join(base, name)
    try {
      const info = await lstat(path)
      if (!info.isDirectory()) continue
      const pid = match[1] ? Number(match[1]) : undefined
      if (folderInUse(pid, info.mtimeMs)) continue
      await remove(path)
      removed++
    } catch {
      failed++
    }
  }
  if (removed > 0 || failed > 0) {
    logger.info('Removed temporary folders left by a stopped server', {
      removed,
      failed,
    })
  }
}
