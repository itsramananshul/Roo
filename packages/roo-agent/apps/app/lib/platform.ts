/** Whether Roo runs on a Mac: decides key names and macOS-only wording. */
export function isMacPlatform(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    navigator.platform.toUpperCase().includes('MAC')
  )
}
