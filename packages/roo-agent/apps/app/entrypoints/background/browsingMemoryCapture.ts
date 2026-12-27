import { getAgentServerUrl } from '@/lib/browser/helpers'
import { logError } from '@/lib/log-error'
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
const RETRY_START_MS = 50
const RETRY_MAX_MS = 5_000
/** How long a page waits for a server that is still starting. */
const PENDING_WAIT_MS = 5 * 60_000

interface PendingCapture {
  tabId: number
  url: string
  title?: string
  expiresAt: number
}

const pending = new Map<number, PendingCapture>()
let retryTimer: ReturnType<typeof setTimeout> | undefined
let retrying = false
let retryDelay = RETRY_START_MS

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

async function freshEnabled(): Promise<boolean> {
  const settings = await getBrowsingMemorySettings()
  enabled = settings.enabled
  enabledCheckedAt = Date.now()
  await browsingMemoryEnabledHint.setValue(enabled).catch(() => {})
  return enabled
}

function scheduleRetry(): void {
  if (retrying || retryTimer !== undefined || pending.size === 0) return
  const delay = retryDelay
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    void retryPending()
  }, delay)
  ;(retryTimer as unknown as { unref?: () => void }).unref?.()
}

function captureBody(capture: PendingCapture) {
  return {
    tabId: capture.tabId,
    url: capture.url,
    ...(capture.title && { title: capture.title }),
  }
}

async function deliver(
  capture: PendingCapture,
  baseUrl: string,
): Promise<void> {
  try {
    await browsingMemoryRequest(
      '/capture',
      {
        method: 'POST',
        body: JSON.stringify(captureBody(capture)),
      },
      baseUrl,
    )
    if (pending.get(capture.tabId) === capture) pending.delete(capture.tabId)
    if (pending.size === 0) retryDelay = RETRY_START_MS
  } catch (error) {
    if (error instanceof TypeError) {
      scheduleRetry()
      return
    }
    if (pending.get(capture.tabId) === capture) pending.delete(capture.tabId)
    logError(error, { message: 'Browsing memory capture request failed' })
  }
}

async function retryPending(): Promise<void> {
  if (retrying || pending.size === 0) return
  retrying = true
  try {
    let allowed: boolean
    try {
      allowed = await freshEnabled()
    } catch {
      return
    }
    if (!allowed) {
      pending.clear()
      retryDelay = RETRY_START_MS
      return
    }
    let baseUrl: string
    try {
      baseUrl = await getAgentServerUrl()
    } catch {
      return
    }
    for (const capture of [...pending.values()]) {
      if (pending.get(capture.tabId) !== capture) continue
      if (capture.expiresAt <= Date.now()) {
        pending.delete(capture.tabId)
        continue
      }
      let tab: chrome.tabs.Tab
      try {
        tab = await chrome.tabs.get(capture.tabId)
      } catch {
        pending.delete(capture.tabId)
        continue
      }
      if (!tab || tab.url !== capture.url || !isCapturableTab(tab, baseUrl)) {
        pending.delete(capture.tabId)
        continue
      }
      try {
        await browsingMemoryRequest(
          '/capture',
          {
            method: 'POST',
            body: JSON.stringify(captureBody(capture)),
          },
          baseUrl,
        )
        if (pending.get(capture.tabId) === capture) {
          pending.delete(capture.tabId)
        }
      } catch (error) {
        if (error instanceof TypeError) {
          continue
        }
        if (pending.get(capture.tabId) === capture)
          pending.delete(capture.tabId)
        logError(error, { message: 'Browsing memory capture request failed' })
      }
    }
  } finally {
    retrying = false
    if (pending.size > 0) scheduleRetry()
    else retryDelay = RETRY_START_MS
  }
}

async function report(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined || !(await isEnabled())) return
  if (!tab.url) return
  let baseUrl: string
  try {
    baseUrl = await getAgentServerUrl()
  } catch {
    if (isCapturableTab(tab)) {
      const capture = captureOf(tab)
      if (capture) {
        pending.set(capture.tabId, capture)
        scheduleRetry()
      }
    }
    return
  }
  if (!isCapturableTab(tab, baseUrl)) return
  const capture = captureOf(tab)
  if (!capture) return
  // Keep the newest capture for the tab while this request is on its way.
  pending.set(capture.tabId, capture)
  await deliver(capture, baseUrl)
}

function captureOf(tab: chrome.tabs.Tab): PendingCapture | undefined {
  if (tab.id === undefined || !tab.url) return undefined
  return {
    tabId: tab.id,
    url: tab.url,
    ...(tab.title && { title: tab.title.slice(0, 2_000) }),
    expiresAt: Date.now() + PENDING_WAIT_MS,
  }
}

export function browsingMemoryCapture(): void {
  browsingMemoryEnabledHint.watch((value) => {
    if (value === null) return
    enabled = value
    enabledCheckedAt = Date.now()
    if (!value) {
      pending.clear()
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      retryTimer = undefined
      retryDelay = RETRY_START_MS
    }
  })
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete') return
    // Cheap reject before any async work: most loads in incognito or on
    // browser pages end here.
    if (!isCapturableTab(tab)) return
    void report(tab).catch((error) => {
      if (!(error instanceof TypeError)) {
        logError(error, { message: 'Browsing memory capture request failed' })
      }
    })
  })
}
