/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * A server stopped between writing a private file's temporary copy and
 * renaming it leaves that copy behind. This removes such copies when a server
 * starts.
 *
 * Only copies of the files named here are removed, only directly beside them,
 * and only once the process that wrote them is gone: another server or profile
 * may be saving in the same folder.
 */

import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { getDataDir } from './data-dir'
import { logger } from './logger'
import { PRIVATE_TEMP_PATTERN } from './vault/secret-vault'

/** A save takes about 2 s at most, so a copy this old is not in use. */
const MIN_AGE_MS = 60_000

/** What `writePrivateFile` writes, by folder below the data directory. */
const PRIVATE_FILES: [folder: string, file: RegExp][] = [
  [
    '',
    /^(klavis-api-key|klavis-connected-apps\.json|server\.json|action-ledger\.json)$/,
  ],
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
