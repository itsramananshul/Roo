/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/** Something the user is told once about damaged data (GET /database-notice). */
export type DatabaseNotice = ReplacedDatabaseNotice | DamagedChatNotice

/** A damaged database was replaced with a new one. */
export interface ReplacedDatabaseNotice {
  kind: 'replaced'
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

/** The text of one chat was damaged; the database itself is fine. */
export interface DamagedChatNotice {
  kind: 'chat'
  id: string
  /** Full path of a copy of the chat's stored text. */
  keptFile: string
}
