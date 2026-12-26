import { storage } from '@wxt-dev/storage'

export const declinedAppsStorage = storage.defineItem<string[]>(
  'local:declinedApps',
  { fallback: [] },
)

/**
 * Connecting an app takes back an earlier "Do it manually" for it. Otherwise
 * the assistant stays told never to use the connection.
 */
export async function forgetDeclinedApps(
  connected: readonly string[],
): Promise<void> {
  const names = new Set(connected.map((name) => name.toLowerCase()))
  const declined = await declinedAppsStorage.getValue()
  const kept = declined.filter((name) => !names.has(name.toLowerCase()))
  if (kept.length < declined.length) await declinedAppsStorage.setValue(kept)
}
