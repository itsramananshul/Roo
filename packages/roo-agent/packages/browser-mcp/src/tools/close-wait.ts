import type { PendingDialog } from '@roo/browser-core/core/page-ui'
import type { PageInfo } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { pageUiOf } from './page-ui-notes'

/** How long a window or group close waits for its tabs to go away. */
export const CLOSE_WAIT_MS = 3_000
const CLOSE_POLL_MS = 50

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Attaches the tabs before closing so a leave-page dialog can be reported. */
export async function watchPagesBeforeClose(
  session: BrowserSession,
  pageIds: readonly number[],
): Promise<void> {
  await Promise.all(
    pageIds.map(async (pageId) => {
      try {
        await session.pages.getSession(pageId, { allowUnresponsive: true })
      } catch {
        // A page that cannot be attached may still close without a dialog.
      }
    }),
  )
}

export interface CloseCheck {
  open: PageInfo[]
  dialog?: PendingDialog
}

/** Waits for the tabs to close, stopping early on a leave-page dialog. */
export async function waitForPagesClosed(
  session: BrowserSession,
  pageIds: readonly number[],
  timeoutMs = CLOSE_WAIT_MS,
  openBefore: readonly PageInfo[] = [],
): Promise<CloseCheck> {
  if (pageIds.length === 0) return { open: [] }
  const tracker = pageUiOf(session)
  const deadline = Date.now() + timeoutMs
  let open: PageInfo[] = openBefore.filter((page) =>
    pageIds.includes(page.pageId),
  )
  let listed = false
  for (;;) {
    const dialog = tracker
      ?.pendingDialogs?.()
      .find((pending) => pageIds.includes(pending.pageId))
    if (dialog) return { open, dialog }
    try {
      const pages = await session.pages.list()
      open = pages.filter((page) => pageIds.includes(page.pageId))
      listed = true
    } catch {
      // A failed listing is not proof of a close; wait for a good one.
    }
    if (listed && open.length === 0) return { open: [] }
    if (Date.now() >= deadline) return { open }
    await sleep(CLOSE_POLL_MS)
  }
}
