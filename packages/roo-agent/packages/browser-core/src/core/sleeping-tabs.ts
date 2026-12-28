import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import type { CdpConnection, SessionId } from './connection'

/** The part of a window's height its toolbar and tab strip take. */
const WINDOW_BARS_PX = 85
const FALLBACK_SIZE = { width: 1280, height: 720 }

/**
 * Whether a page has no renderer: it crashed, or the browser put the tab to
 * sleep to save memory. By name, since the error comes from the backend.
 */
export function isCrashed(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'PageGoneError' &&
    (error as { reason?: string }).reason === 'crashed'
  )
}

/**
 * Loads the page a sleeping tab shows, as the browser does when its user
 * clicks the tab, but without bringing it to the front. Not Page.reload: that
 * would send a submitted form again.
 */
export async function loadSleepingPage(session: ProtocolApi): Promise<boolean> {
  try {
    const { currentIndex, entries } = await session.Page.getNavigationHistory()
    const entry = entries[currentIndex]
    if (!entry) return false
    await session.Page.navigateToHistoryEntry({ entryId: entry.id })
    return true
  } catch {
    return false
  }
}

/**
 * Gives pages woken in the background a size. The browser sizes such a tab
 * only once it is shown; until then its page is 0 by 0 pixels, everything on
 * it counts as off-screen and no click reaches it.
 */
export class BackgroundSizes {
  private readonly watched = new Map<SessionId, () => void>()

  constructor(private readonly cdp: CdpConnection) {}

  /**
   * Only for a page whose renderer has answered: Chromium 155 ends as a whole
   * when a sleeping tab is asked to change its size.
   */
  async ensure(sessionId: SessionId, targetId: string): Promise<void> {
    try {
      const { Page, Emulation } = this.cdp.session(sessionId)
      const { cssLayoutViewport } = await Page.getLayoutMetrics()
      if (cssLayoutViewport.clientWidth > 0) return
      // Each load in the background starts at 0 by 0 again.
      this.watch(sessionId, targetId)
      await Emulation.setDeviceMetricsOverride({
        ...(await this.windowSize(targetId)),
        deviceScaleFactor: 0,
        mobile: false,
      })
      // The page keeps the size, and follows its window once it is shown.
      await Emulation.clearDeviceMetricsOverride()
    } catch {
      // The page works without it, except for clicks.
    }
  }

  forget(sessionId: SessionId): void {
    this.watched.get(sessionId)?.()
    this.watched.delete(sessionId)
  }

  forgetAll(): void {
    for (const sessionId of [...this.watched.keys()]) this.forget(sessionId)
  }

  private watch(sessionId: SessionId, targetId: string): void {
    if (this.watched.has(sessionId) || !this.cdp.onSessionEvent) return
    this.watched.set(
      sessionId,
      this.cdp.onSessionEvent('Page.frameNavigated', (params, from) => {
        const { frame } = params as { frame?: { parentId?: string } }
        if (from !== sessionId || !frame || frame.parentId) return
        void this.ensure(sessionId, targetId)
      }),
    )
  }

  private async windowSize(
    targetId: string,
  ): Promise<{ width: number; height: number }> {
    try {
      const { bounds } = await this.cdp.Browser.getWindowForTarget({ targetId })
      const { width = 0, height = 0 } = bounds
      if (width > 0 && height > WINDOW_BARS_PX) {
        return { width, height: height - WINDOW_BARS_PX }
      }
    } catch {
      // The size of the window is only the better guess.
    }
    return FALLBACK_SIZE
  }
}
