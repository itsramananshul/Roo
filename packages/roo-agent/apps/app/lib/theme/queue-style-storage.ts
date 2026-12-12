import { storage } from '@wxt-dev/storage'
import { useStoredValue } from './look-storage'

/**
 * How messages typed while Roo works are shown (Settings > Appearance):
 * an "Up next" card above the message box, or bubbles in the chat.
 */
export type QueueStyle = 'card' | 'bubbles'

export const QUEUE_STYLE_DEFAULT: QueueStyle = 'card'

export const queueStyleStorage = storage.defineItem<QueueStyle>(
  'local:queueStyle',
  { fallback: QUEUE_STYLE_DEFAULT },
)

export const useQueueStyle = () =>
  useStoredValue<QueueStyle>(queueStyleStorage, QUEUE_STYLE_DEFAULT)
