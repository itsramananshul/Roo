import { logError } from '@/lib/log-error'

/** Closes a panel that a hold has opened, which gives the focus back to the page. */
export async function closePanelOfHold(tabId: number): Promise<void> {
  try {
    // Only when needed: loading it already reads the browser's storage.
    const { closeSidePanel } = await import('@/lib/browser/toggleSidePanel')
    await closeSidePanel({ tabId })
  } catch (error) {
    logError(error, { message: 'Could not close the panel after a cancel' })
  }
}
