import { storage } from '@wxt-dev/storage'

export interface SelectedTextData {
  text: string
  pageUrl: string
  pageTitle: string
  tabId: number
  timestamp: number
  /** The page selection was longer and only its start was kept. */
  truncated?: boolean
  totalLength?: number
}

/**
 * Map of tabId → selected text. Each tab's selection is independent.
 *
 * In memory only: this is text from the user's pages, Incognito ones included,
 * and a tab id means nothing after a restart. Web pages may not read session
 * storage, so the content script must never import this; it sends its selection
 * to the background instead.
 */
export const selectedTextStorage = storage.defineItem<
  Record<string, SelectedTextData>
>('session:selectedTextMap', { defaultValue: {} })
