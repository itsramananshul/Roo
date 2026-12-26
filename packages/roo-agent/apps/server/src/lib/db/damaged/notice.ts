/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What the user still has to be told about a replaced database. It is a small
 * file next to the database, so it survives a restart, and it is gone once the
 * user has closed the message.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseNotice } from '@roo/shared/types/database-notice'
import { z } from 'zod'

const noticeSchema = z.object({
  id: z.string(),
  keptFile: z.string(),
  chats: z.number(),
  cutShort: z.number(),
  complete: z.boolean(),
}) satisfies z.ZodType<DatabaseNotice>

export function noticePath(folder: string): string {
  return join(folder, 'damaged-database-notice.json')
}

export function readNotice(folder: string): DatabaseNotice | null {
  const path = noticePath(folder)
  if (!existsSync(path)) return null
  try {
    return noticeSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

/** Forgets the message the user closed; a newer one stays. */
export function dismissNotice(folder: string, id: string): void {
  if (readNotice(folder)?.id === id) rmSync(noticePath(folder), { force: true })
}
