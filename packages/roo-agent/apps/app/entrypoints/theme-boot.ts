import {
  type Appearance,
  applyAppearance,
  DARK_QUERY,
  hasAppearance,
  parseAppearance,
  recallComputerIsDark,
  recallForOpening,
  resolveMode,
} from '@/lib/theme/appearance'

/**
 * Runs in <head> before the first paint, so a page never opens in the wrong
 * mode or look and then changes. It has to be a plain script file: module
 * scripts run too late, and extension pages may not run inline ones.
 */
export default defineUnlistedScript(() => {
  const root = document.documentElement
  const browserIsDark = window.matchMedia(DARK_QUERY).matches
  const apply = (appearance: Appearance) =>
    applyAppearance(
      root,
      appearance,
      resolveMode(appearance.theme, browserIsDark, recallComputerIsDark()) ??
        (browserIsDark ? 'dark' : 'light'),
    )
  const remembered = recallForOpening(browserIsDark)
  if (remembered) {
    apply(remembered)
    return
  }
  // Nothing remembered yet (first page after installing or updating).
  const showSaved = async () => {
    let saved: unknown = null
    try {
      saved = await chrome.storage.local.get(['theme', 'darkLook', 'lightLook'])
    } catch {
      // Open in the default look, as the appearance store does.
    }
    // By now the user may have chosen, here or in another window. Anything
    // already on this page or remembered is newer than this answer.
    if (hasAppearance(root)) return
    apply(recallForOpening(browserIsDark) ?? parseAppearance(saved))
  }
  void showSaved()
})
