/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * What an Incognito chat leaves on the disk while it is open: its scratch
 * folder and the large outputs of its tools. Both go when the chat does.
 *
 * A scratch folder alone does not tell whose it is. So each Incognito chat is
 * marked on the disk before its first run, and only a marked chat's files are
 * ever removed. The next server finds the marks of one that crashed.
 */

import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  removeSandboxWorkspace,
  sandboxDirName,
} from '../tools/sandbox/workspace'
import { getDataDir } from './data-dir'
import { logger } from './logger'
import { removePrivateFile, writePrivateFile } from './vault/secret-vault'

interface IncognitoMark {
  conversationId: string
  /** The server process the chat is open in. */
  pid: number
}

const MARKS_DIR = 'incognito'

function markPath(conversationId: string): string {
  return join(getDataDir(), MARKS_DIR, `${sandboxDirName(conversationId)}.json`)
}

/** The folder inside the output directory that only this chat writes to. */
export function incognitoOutputFolder(conversationId: string): string {
  return `incognito-${sandboxDirName(conversationId)}`
}

/** Says on the disk that this chat's files may be removed. */
export async function markIncognitoChat(conversationId: string): Promise<void> {
  const mark: IncognitoMark = { conversationId, pid: process.pid }
  await writePrivateFile(markPath(conversationId), JSON.stringify(mark))
}

/** The chat is a saved one now: its files stay. */
export function unmarkIncognitoChat(conversationId: string): Promise<void> {
  return removePrivateFile(markPath(conversationId))
}

/**
 * Whether a download of the user is still in there: it can land in the folder
 * of a tool, and is moved from it when it is finished (capture-notes.ts).
 */
async function holdsUserDownload(folder: string): Promise<boolean> {
  const names = await readdir(folder).catch(() => [])
  return names.some((name) => name.startsWith('arriving-'))
}

/** Removes a marked chat's files, and the mark once all of them are gone. */
export async function removeIncognitoChatFiles(
  conversationId: string,
): Promise<void> {
  await removeSandboxWorkspace(conversationId)
  const outputs = join(
    getDataDir(),
    'tool-output',
    incognitoOutputFolder(conversationId),
  )
  if (await holdsUserDownload(outputs)) return
  // A link is removed itself, not what it leads to.
  await rm(outputs, { recursive: true, force: true })
  await unmarkIncognitoChat(conversationId)
}

/** Whether another server still has the chat open; any doubt counts as yes. */
function isOpenElsewhere(pid: number): boolean {
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Removes the files of the Incognito chats that a stopped server left behind.
 * Runs before this server has a chat of its own. Never throws: what cannot be
 * removed is left for the next start.
 */
export async function removeIncognitoLeftovers(
  isSaved: (conversationId: string) => Promise<boolean>,
): Promise<void> {
  const dir = join(getDataDir(), MARKS_DIR)
  let removed = 0
  let failed = 0
  for (const name of await readdir(dir).catch(() => [])) {
    try {
      const path = join(dir, name)
      if (!name.endsWith('.json') || !(await lstat(path)).isFile()) continue
      const mark = JSON.parse(await readFile(path, 'utf8')) as IncognitoMark
      if (
        typeof mark.conversationId !== 'string' ||
        !Number.isInteger(mark.pid) ||
        markPath(mark.conversationId) !== path ||
        isOpenElsewhere(mark.pid)
      )
        continue
      if (await isSaved(mark.conversationId)) {
        await unmarkIncognitoChat(mark.conversationId)
        continue
      }
      await removeIncognitoChatFiles(mark.conversationId)
      removed++
    } catch {
      failed++
    }
  }
  if (removed > 0 || failed > 0) {
    logger.info('Removed files of Incognito chats left by a stopped server', {
      removed,
      failed,
    })
  }
}
