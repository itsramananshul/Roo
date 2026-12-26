/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Told once after a damaged database was replaced (GET /database-notice). */
export interface DatabaseNotice {
  id: string
  /** Full path of the damaged file, which is kept unchanged. */
  keptFile: string
  /** Chats that were brought over. */
  chats: number
  /** How many of them have only some of their messages. */
  cutShort: number
  /** False when something besides those messages may be missing. */
  complete: boolean
}
