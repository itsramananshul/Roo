import type { BrowserSession } from '@roo/browser-core/core/session'
import { downloadsOf } from './downloads-tracker'
import { pageUiOf } from './page-ui-notes'

/** How far to follow pop-ups back to the tab a read opened. */
const MAX_OPENER_HOPS = 5

/**
 * A navigation to an attachment answers before Chromium sends its
 * downloadWillBegin, so keep listening briefly after the read ends; the
 * listener is removed before the returned stop function settles.
 */
const LATE_DOWNLOAD_GRACE_MS = 250

/**
 * Watches the downloads a read's own background tab `pageId` starts, including
 * frames in it and pop-ups it opens, and cancels only those. Downloads of the
 * user or other tabs, at the same address too, are left alone. Download
 * events are used instead of a page download behavior, which in Chromium
 * would deny downloads for the whole profile and turn Roo's download events
 * off. Returns the function that removes the listener (briefly after pending
 * navigation downloads can still be reported); await it in a finally.
 */
export async function watchTabDownloads(
  browserSession: BrowserSession,
  pageId: number,
): Promise<(immediate?: boolean) => Promise<void>> {
  const protocol = (browserSession as { protocol?: BrowserSession['protocol'] })
    .protocol
  const browser = protocol?.Browser
  if (!browser || typeof browser.on !== 'function') return async () => {}
  const downloads = downloadsOf(browserSession)
  const pageUi = pageUiOf(browserSession)
  await Promise.all([
    downloads?.ensureEvents().catch(() => {}),
    pageUi?.ensureTargetDiscovery?.().catch(() => {}),
  ])
  const pages = browserSession.pages
  const info = pages.getInfo?.(pageId)
  const tabId = info?.tabId
  let targetId = info?.targetId
  if (targetId === undefined) {
    const session = await pages
      .getSession?.(pageId, { allowUnresponsive: true })
      .catch(() => undefined)
    targetId = session?.targetId
  }
  if (targetId === undefined && tabId === undefined) return async () => {}

  const isOwnTab = (
    candidate: { targetId?: string; tabId?: number } | undefined,
  ): boolean => {
    if (!candidate) return false
    if (targetId !== undefined && candidate.targetId === targetId) return true
    return tabId !== undefined && candidate.tabId === tabId
  }

  const isOwnTarget = (target: string | undefined): boolean => {
    let current = target
    for (let hop = 0; current !== undefined && hop <= MAX_OPENER_HOPS; hop++) {
      if (current === targetId) return true
      const popup = pageUi
        ?.recentPopups()
        .find((entry) => entry.targetId === current)
      if (!popup) return false
      if (targetId !== undefined && popup.openerTargetId === targetId) {
        return true
      }
      if (popup.openerPageId === pageId) return true
      const opener =
        popup.openerPageId === undefined
          ? undefined
          : pages.getInfo?.(popup.openerPageId)
      if (opener && isOwnTab(opener)) return true
      if (popup.openerTargetId !== undefined) {
        current = popup.openerTargetId
        continue
      }
      if (opener?.targetId === undefined) return false
      current = opener.targetId
    }
    return false
  }

  const isMineNow = (frameId: string): boolean => {
    if (frameId === targetId) return true
    const direct = pages.getInfoByTarget?.(frameId)
    if (direct) {
      if (isOwnTab(direct)) return true
      if (isOwnTarget(direct.targetId)) return true
    }
    return isOwnTarget(frameId)
  }

  const belongsToTab = async (frameId: string): Promise<boolean> => {
    if (isMineNow(frameId)) return true
    const pageOfFrame = (browserSession as Partial<BrowserSession>).pageOfFrame
    if (typeof pageOfFrame !== 'function') return false
    const page = await pageOfFrame
      .call(browserSession, frameId)
      .catch(() => undefined)
    if (!page) return false
    if (targetId !== undefined && page.targetId === targetId) return true
    if (tabId !== undefined && page.tabId === tabId) return true
    return isOwnTarget(page.targetId)
  }

  const cancel = (guid: string) => {
    if (downloads) void downloads.cancelHidden(guid).catch(() => {})
    else void browser.cancelDownload({ guid }).catch(() => {})
  }

  const listener = browser.on('downloadWillBegin', (event) => {
    if (!event.guid || !event.frameId) return
    if (isMineNow(event.frameId)) {
      cancel(event.guid)
      return
    }
    void belongsToTab(event.frameId)
      .then((mine) => {
        if (mine) cancel(event.guid)
      })
      .catch(() => {})
  })
  let stopped: Promise<void> | undefined
  let removed = false
  const remove = () => {
    if (removed) return
    removed = true
    try {
      listener()
    } catch {}
  }
  return (immediate = false) => {
    if (!stopped) {
      if (immediate) {
        remove()
        stopped = Promise.resolve()
      } else {
        stopped = new Promise<void>((resolve) => {
          setTimeout(() => {
            remove()
            resolve()
          }, LATE_DOWNLOAD_GRACE_MS)
        })
      }
    }
    return stopped
  }
}
