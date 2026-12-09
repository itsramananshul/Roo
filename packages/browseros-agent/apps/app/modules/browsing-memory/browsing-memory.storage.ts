import { storage } from '@wxt-dev/storage'

/**
 * A local mirror of the server's `enabled` flag, written by the settings UI
 * and read by the background capture listener. It only decides whether the
 * background bothers to report a page load; the server re-checks its own
 * setting on every capture, so a stale mirror can never index a page while
 * browsing memory is off. Null means "not known yet; ask the server".
 */
export const browsingMemoryEnabledHint = storage.defineItem<boolean | null>(
  'local:browsing-memory-enabled',
  { fallback: null },
)
