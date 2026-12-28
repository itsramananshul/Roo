import type { BrowserSession } from '@roo/browser-core/core/session'
import { clearPageEmulation } from './emulate'
import { stopFileChooser } from './file-chooser'
import { clearRoutes } from './network-route'
import { findPageMonitor } from './page-monitor'
import { cancelPick } from './point'

/**
 * Switches off what would keep a page from working for the user once the
 * agent is gone: a file button that waits for the agent, the element picker
 * that takes every click, a page left offline or slowed down, and blocked or
 * faked requests. What the user may have asked to look at (a phone size, a
 * colour scheme) stays until the tab goes back or it is reset.
 */
export async function endPageWork(
  session: BrowserSession,
  pageId: number,
): Promise<void> {
  cancelPick(session, pageId)
  const targetId = session.pages.getInfo(pageId)?.targetId
  const monitor = targetId ? findPageMonitor(session, targetId) : undefined
  // One that fails (the tab may be closing) must not keep the others on.
  await Promise.allSettled([
    stopFileChooser(session, pageId),
    clearPageEmulation(session, pageId, ['network', 'cpu']),
    ...(monitor ? [clearRoutes(monitor)] : []),
  ])
}
