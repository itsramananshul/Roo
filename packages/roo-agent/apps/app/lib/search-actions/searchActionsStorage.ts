import { storage } from '@wxt-dev/storage'
import type { ChatAction } from '@/lib/chat-actions/types'
import type { LegacyChatMode } from '@/modules/chat/chat-types'

/**
 * @public
 */
export interface SearchActionStorage {
  query: string
  /** Written by older versions only; ignored. */
  mode?: LegacyChatMode
  action?: ChatAction
}

/**
 * @public
 */
export const searchActionsStorage = storage.defineItem<SearchActionStorage>(
  'local:search-actions',
)
