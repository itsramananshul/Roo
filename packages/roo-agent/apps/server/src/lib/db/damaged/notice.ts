/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What the user still has to be told about damaged data. Each message is a
 * small file next to the database, so it survives a restart, and it is gone
 * once the user has closed the message.
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { DatabaseNotice } from '@roo/shared/types/database-notice'
import { z } from 'zod'

const REPLACED = 'damaged-database-notice.json'
const CHAT = /^damaged-chat-notice-.+\.json$/

const noticeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('replaced'),
    id: z.string(),
    keptFile: z.string(),
    chats: z.number(),
    cutShort: z.number(),
    complete: z.boolean(),
  }),
  z.object({
    kind: z.literal('chat'),
    id: z.string(),
    keptFile: z.string(),
  }),
]) satisfies z.ZodType<DatabaseNotice>

/** Where the message about a replaced database is. */
export function noticePath(folder: string): string {
  return join(folder, REPLACED)
}

/** Adds the message about one damaged chat. */
export function tellAboutChat(folder: string, keptFile: string): void {
  const id = crypto.randomUUID()
  const notice: DatabaseNotice = { kind: 'chat', id, keptFile }
  // The time in the name keeps them in order.
  const name = `damaged-chat-notice-${Date.now()}-${id}.json`
  writeFileSync(join(folder, name), JSON.stringify(notice))
}

/** The next message to show: the oldest, so an open one is never swapped. */
export function readNotice(folder: string): DatabaseNotice | null {
  return notices(folder)[0]?.notice ?? null
}

/** Forgets the message the user closed; the others stay. */
export function dismissNotice(folder: string, id: string): void {
  for (const { path, notice } of notices(folder)) {
    if (notice.id === id) rmSync(path, { force: true })
  }
}

function notices(folder: string) {
  if (!existsSync(folder)) return []
  const names = readdirSync(folder)
  return [REPLACED, ...names.filter((name) => CHAT.test(name)).sort()]
    .filter((name) => names.includes(name))
    .flatMap((name) => {
      const path = join(folder, name)
      try {
        const notice = noticeSchema.parse(
          JSON.parse(readFileSync(path, 'utf8')),
        )
        return [{ path, notice }]
      } catch {
        return []
      }
    })
}
