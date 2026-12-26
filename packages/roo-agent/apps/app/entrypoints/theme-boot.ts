import {
  applyAppearance,
  parseAppearance,
  recallAppearance,
  SYSTEM_DARK_QUERY,
} from '@/lib/theme/appearance'

/**
 * Runs in <head> before the first paint, so a page never opens in the wrong
 * mode or look and then changes. It has to be a plain script file: module
 * scripts run too late, and extension pages may not run inline ones.
 */
export default defineUnlistedScript(() => {
  const root = document.documentElement
  const systemIsDark = window.matchMedia(SYSTEM_DARK_QUERY).matches
  const remembered = recallAppearance()
  if (remembered) {
    applyAppearance(root, remembered, systemIsDark)
    return
  }
  // Nothing remembered yet (first page after installing or updating).
  void chrome.storage.local
    .get(['theme', 'darkLook', 'lightLook'])
    .then((saved) =>
      applyAppearance(root, parseAppearance(saved), systemIsDark),
    )
})
