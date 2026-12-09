import { getAgentServerUrl } from '@/lib/browseros/helpers'
import { sentry } from '@/lib/sentry/sentry'
import {
  browsingMemoryRequest,
  getBrowsingMemorySettings,
} from '@/modules/browsing-memory/browsing-memory.api'
import { isCapturableTab } from '@/modules/browsing-memory/browsing-memory.helpers'
import { browsingMemoryEnabledHint } from '@/modules/browsing-memory/browsing-memory.storage'

/**
 * The capture hook for browsing memory: tells the server when a tab finished
 * loading a web page, so it can read and index the page after it settles.
 *
 * The tabs API is the trigger because it is the one place that reliably sees
 * every load completing together with the tab's incognito flag; the server
 * attaches only to tabs it is told about. Incognito tabs, browser and
 * extension pages, and Roo's own server are filtered here and never sent.
 * Nothing is sent while browsing memory is off: the enabled flag is mirrored
 * in extension storage by the settings UI and refreshed from the server at
 * most once a minute. The request is fire-and-forget, so page loads never
 * wait on it; the server re-checks the setting and every URL rule itself.
 */

const ENABLED_REFRESH_MS = 60_000

let enabled: boolean | null = null
let enabledCheckedAt = 0

async function isEnabled(): Promise<boolean> {
  const now = Date.now()
  if (enabled !== null && now - enabledCheckedAt < ENABLED_REFRESH_MS) {
    return enabled
  }
  enabledCheckedAt = now
  try {
    enabled = (await getBrowsingMemorySettings()).enabled
    await browsingMemoryEnabledHint.setValue(enabled)
  } catch {
    // Server not up yet: fall back to the last mirrored value.
    enabled = (await browsingMemoryEnabledHint.getValue()) ?? false
  }
  return enabled
}

async function report(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined || !(await isEnabled())) return
  const baseUrl = await getAgentServerUrl()
  if (!isCapturableTab(tab, baseUrl)) return
  await browsingMemoryRequest(
    '/capture',
    {
      method: 'POST',
      body: JSON.stringify({
        tabId: tab.id,
        url: tab.url,
        ...(tab.title && { title: tab.title.slice(0, 2_000) }),
      }),
    },
    baseUrl,
  )
}

export function browsingMemoryCapture(): void {
  browsingMemoryEnabledHint.watch((value) => {
    if (value === null) return
    enabled = value
    enabledCheckedAt = Date.now()
  })
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete') return
    // Cheap reject before any async work: most loads in incognito or on
    // browser pages end here.
    if (!isCapturableTab(tab)) return
    void report(tab).catch((error) => {
      if (!(error instanceof TypeError)) {
        sentry.captureException(error, {
          extra: { message: 'Browsing memory capture request failed' },
        })
      }
    })
  })
}
