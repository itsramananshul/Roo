/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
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
