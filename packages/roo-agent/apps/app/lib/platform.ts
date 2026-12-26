/** Whether Roo runs on a Mac: decides key names and macOS-only wording. */
export function isMacPlatform(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    navigator.platform.toUpperCase().includes('MAC')
  )
}

/** The user's computer, for sentences shown on every system. */
export function thisComputer(isMac = isMacPlatform()): string {
  return isMac ? 'this Mac' : 'this PC'
}

/** The browsers the import hint names. Safari exists only on a Mac. */
export function importHintBrowsers(isMac = isMacPlatform()): string {
  return isMac ? 'Chrome, Edge or Safari' : 'Chrome, Edge or Brave'
}
