/**
 * Microphone permission for the extension.
 *
 * Chrome stores the grant per origin, here `chrome-extension://<id>`, and
 * every extension page shares it. A side panel cannot show the permission
 * prompt, so getUserMedia there fails until the grant exists. The fix is the
 * mic-permission page: an extension page opened in a normal tab, where the
 * prompt can appear, whose grant then covers the panel too.
 */

export type MicPermissionState = 'granted' | 'prompt' | 'denied' | 'unknown'

export async function queryMicPermission(): Promise<MicPermissionState> {
  try {
    const status = await navigator.permissions.query({
      name: 'microphone' as PermissionName,
    })
    return status.state
  } catch {
    return 'unknown'
  }
}

/** Subscribes to grant changes (e.g. allowed from the permission tab). */
export function watchMicPermission(
  onChange: (state: MicPermissionState) => void,
): () => void {
  let status: PermissionStatus | undefined
  let disposed = false
  const handler = () => {
    if (status) onChange(status.state)
  }
  navigator.permissions
    .query({ name: 'microphone' as PermissionName })
    .then((result) => {
      if (disposed) return
      status = result
      onChange(result.state)
      result.addEventListener('change', handler)
    })
    .catch(() => onChange('unknown'))
  return () => {
    disposed = true
    status?.removeEventListener('change', handler)
  }
}

export const MIC_PERMISSION_PAGE = '/mic-permission.html'

export function openMicPermissionPage(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(MIC_PERMISSION_PAGE) })
}

/**
 * A blocked origin never prompts again; only Chrome's site settings can lift
 * it. Extensions may open chrome://settings in a tab.
 */
export function openMicSiteSettings(): void {
  const origin = new URL(chrome.runtime.getURL('/')).origin
  void chrome.tabs.create({
    url: `chrome://settings/content/siteDetails?site=${encodeURIComponent(origin)}`,
  })
}
