/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { storage, type WxtStorageItem } from '@wxt-dev/storage'
import type { AskUserRequest } from './ask-user.api'

let item:
  | WxtStorageItem<AskUserRequest[] | null, Record<string, unknown>>
  | undefined

/**
 * The full list of open questions, as the background sees it on its server
 * stream. Open panels follow it too, so an idle panel shows a question from an
 * agent without a chat and drops one answered elsewhere.
 */
export function pendingQuestionsStorage(): WxtStorageItem<
  AskUserRequest[] | null,
  Record<string, unknown>
> {
  item ??= storage.defineItem<AskUserRequest[] | null>(
    'session:ask-user-pending-questions',
    { fallback: null },
  )
  return item
}
