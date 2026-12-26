/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'

/**
 * The download folder the user has set in the browser, or undefined when it
 * cannot be told. No command of the browser says it, so it is read from the
 * settings of the open profile, next to which the browser keeps the server's
 * folder (`executionDir`). Of that file only this one setting is used.
 */
export async function usersDownloadFolder(
  session: BrowserSession,
  executionDir: string,
): Promise<string | undefined> {
  try {
    const { profiles } = await session.protocol.Browser.getProfiles()
    const folders = await Promise.all(
      profiles
        .filter(({ loaded }) => loaded)
        .map(({ directory }) =>
          folderIn(join(dirname(executionDir), directory)),
        ),
    )
    // A download does not say from which profile it is.
    return new Set(folders).size === 1 ? folders[0] : undefined
  } catch {
    return undefined
  }
}

async function folderIn(profile: string): Promise<string | undefined> {
  const settings = JSON.parse(
    await readFile(join(profile, 'Preferences'), 'utf8'),
  ) as { download?: { default_directory?: unknown } }
  const folder = settings.download?.default_directory
  return typeof folder === 'string' && isAbsolute(folder) ? folder : undefined
}
