/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { homedir } from 'node:os'
import { resolve } from 'node:path'

/** Turns a leading `~` into the user's home folder, as a shell does. */
export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\'))
    return resolve(homedir(), path.slice(2))
  return path
}
