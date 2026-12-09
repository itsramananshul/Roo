import { storage } from '@wxt-dev/storage'
import type { UpdateNotice } from './updates'

/**
 * The background check's last finding, watched by the side panel badge.
 * Kept apart from updates.ts so that module stays importable outside the
 * extension runtime (tests).
 */
export const updateNoticeStorage = storage.defineItem<UpdateNotice | null>(
  'local:roo-update-notice',
  { fallback: null },
)
