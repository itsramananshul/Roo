import {
  type Appearance,
  applyAppearance,
  DARK_QUERY,
  parseAppearance,
  recallAppearance,
  recallComputerIsDark,
  resolveMode,
} from '@/lib/theme/appearance'

/**
 * Runs in <head> before the first paint, so a page never opens in the wrong
 * mode or look and then changes. It has to be a plain script file: module
 * scripts run too late, and extension pages may not run inline ones.
 */
export default defineUnlistedScript(() => {
  const browserIsDark = window.matchMedia(DARK_QUERY).matches
  const apply = (appearance: Appearance) =>
    applyAppearance(
      document.documentElement,
      appearance,
      resolveMode(appearance.theme, browserIsDark, recallComputerIsDark()) ??
        (browserIsDark ? 'dark' : 'light'),
    )
  const remembered = recallAppearance()
  if (remembered) {
    apply(remembered)
    return
  }
  // Nothing remembered yet (first page after installing or updating).
  void chrome.storage.local
    .get(['theme', 'darkLook', 'lightLook'])
    .then((saved) => apply(parseAppearance(saved)))
})
