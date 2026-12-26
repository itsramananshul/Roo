/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Keeps the stored text of a damaged chat. Roo shows only the messages that
 * are whole, and the next save writes only those back, so the text has to be
 * somewhere else before that.
 */

import {
  chmodSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { logger } from '../../logger'
import { databaseName, datedPath, realFile } from './swap-files'

const LABEL = 'damaged-chat'
const EXTENSION = '.txt'

/**
 * Writes the text next to the database, readable by the same people. Returns
 * the new file, or null when the same text is kept already. Throws when it
 * can't be kept; the caller must not write over the text then.
 */
export function keepChatText(path: string, text: Uint8Array): string | null {
  const dbPath = realFile(path)
  const { mode } = statSync(dbPath)
  if (isKept(dbPath, text)) return null

  const kept = datedPath(dbPath, LABEL, EXTENSION)
  // Never over a file another Roo has just made under the same name.
  const file = openSync(kept, 'wx', mode)
  try {
    try {
      writeFileSync(file, text, { flush: true })
    } finally {
      // Windows can't delete it while it is open.
      closeSync(file)
    }
    chmodSync(kept, mode)
    if (!isSame(kept, text)) throw new Error('It was not written completely.')
  } catch (error) {
    rmSync(kept, { force: true })
    throw error
  }
  logger.warn('The text of a chat is damaged; kept it next to the database', {
    kept,
  })
  return kept
}

function isKept(dbPath: string, text: Uint8Array): boolean {
  const folder = dirname(dbPath)
  const start = `${databaseName(dbPath)}-${LABEL}-`
  return readdirSync(folder)
    .filter((name) => name.startsWith(start) && name.endsWith(EXTENSION))
    .some((name) => isSame(join(folder, name), text))
}

function isSame(path: string, text: Uint8Array): boolean {
  const size = statSync(path, { throwIfNoEntry: false })?.size
  return size === text.length && readFileSync(path).equals(text)
}
