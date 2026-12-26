/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOwnerOnlyFolder } from './windows-owner-only'

/**
 * Creates a folder whose name starts with `prefix`, like mkdtemp, that only
 * this user, the system and administrators can open. Throws OwnerOnlyError
 * when Windows cannot keep it private.
 */
export async function makePrivateFolder(prefix: string): Promise<string> {
  // On Windows mkdtemp takes over whoever the temp folder lets in.
  if (process.platform !== 'win32') return mkdtemp(prefix)
  const directory = `${prefix}${randomBytes(3).toString('hex')}`
  createOwnerOnlyFolder(directory)
  return directory
}

/** What Roo keeps in a folder of its own while it works on it. */
export const TEMPORARY_FOLDER_KINDS = [
  'import-db',
  'voice',
  'translate',
  'audio',
  'audio-dl',
  'ocr',
  'compute',
  'acp-probe',
] as const

/**
 * The names `makeTemporaryFolder` gives. The group is the number of the process
 * that made the folder; older versions left it out.
 */
export const TEMPORARY_FOLDER_PATTERN = new RegExp(
  `^roo-(?:${TEMPORARY_FOLDER_KINDS.join('|')})-(?:(\\d+)-)?[A-Za-z0-9]{6}$`,
)

/**
 * Creates a private folder in the temp directory. The caller removes it when
 * done; if Roo is stopped before that, the next start does.
 */
export function makeTemporaryFolder(
  kind: (typeof TEMPORARY_FOLDER_KINDS)[number],
): Promise<string> {
  return makePrivateFolder(join(tmpdir(), `roo-${kind}-${process.pid}-`))
}
