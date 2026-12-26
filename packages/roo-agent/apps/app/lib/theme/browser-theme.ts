import { getRooAdapter } from '@/lib/browser/adapter'
import { BROWSER_PREFS } from '@/lib/browser/prefs'
import type { Theme } from './appearance'

/** The browser saves its Mode as a number: the place in this list. */
const BROWSER_VALUES: Theme[] = ['system', 'light', 'dark']

/** The browser's own Mode; null in a browser that doesn't share it with Roo. */
export async function readBrowserTheme(): Promise<Theme | null> {
  try {
    const pref = await getRooAdapter().getPref(BROWSER_PREFS.COLOR_SCHEME)
    return BROWSER_VALUES[pref.value] ?? null
  } catch {
    return null
  }
}

/** Switches toolbar, tabs and websites too. False when the browser refuses. */
export async function setBrowserTheme(theme: Theme): Promise<boolean> {
  try {
    return await getRooAdapter().setPref(
      BROWSER_PREFS.COLOR_SCHEME,
      BROWSER_VALUES.indexOf(theme),
    )
  } catch {
    return false
  }
}
