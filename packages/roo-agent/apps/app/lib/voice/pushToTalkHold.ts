import { logError } from '@/lib/log-error'
import { takeEarlyKeys } from './earlyKeys'
import { edgeOfUnseenHold, type VoiceShortcut } from './shortcut'

/** How the hold that opened this panel ended while it loaded, null if it goes on. */
export function endOfEarlyHold(
  shortcut: VoiceShortcut,
): 'release' | 'interrupt' | null {
  for (const { type, event } of takeEarlyKeys()) {
    const edge = edgeOfUnseenHold(shortcut, type, event)
    if (edge) return edge
  }
  return null
}

/** Closes the panel a hold has opened, which gives the focus back to the page. */
export async function closePanelOfHold(tabId: number): Promise<void> {
  try {
    // Only when needed: loading it already reads the browser's storage.
    const { closeSidePanel } = await import('@/lib/browser/toggleSidePanel')
    await closeSidePanel({ tabId })
  } catch (error) {
    logError(error, { message: 'Could not close the panel after a cancel' })
  }
}
