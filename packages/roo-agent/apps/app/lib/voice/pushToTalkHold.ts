import { logError } from '@/lib/log-error'
import {
  HotkeyTracker,
  showsShortcutReleased,
  type VoiceShortcut,
} from './shortcut'

/**
 * How the first key that ended a hold while the panel was loading ended it: the
 * shortcut was let go, or a character was typed with it.
 */
export function keyThatEndedHold(
  keys: KeyboardEvent[],
  shortcut: VoiceShortcut,
): 'release' | 'typing' | undefined {
  const tracker = new HotkeyTracker(shortcut)
  for (const event of keys) {
    if (showsShortcutReleased(event, shortcut)) return 'release'
    const isNewKey = event.type === 'keydown' && !event.repeat
    if (isNewKey && !tracker.isComboKey(event.code)) return 'typing'
  }
  return undefined
}

/**
 * Closes the panel that a hold has opened, which gives the focus back to the
 * page. Null means that the panel was open before the hold: it stays.
 */
export async function closePanelOfHold(tabId: number | null): Promise<void> {
  if (tabId === null) return
  try {
    // Only when needed: loading it already reads the browser's storage.
    const { closeSidePanel } = await import('@/lib/browser/toggleSidePanel')
    await closeSidePanel({ tabId })
  } catch (error) {
    logError(error, { message: 'Could not close the panel after a cancel' })
  }
}
