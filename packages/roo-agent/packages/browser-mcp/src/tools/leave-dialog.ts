import type { PendingDialog } from '@roo/browser-core/core/page-ui'
import { PageStillOpenError } from '@roo/browser-core/core/pages'
import type { BrowserSession } from '@roo/browser-core/core/session'
import {
  type TabCaller,
  tabOwnershipOf,
} from '@roo/browser-core/core/tab-ownership'
import { waitForPagesClosed } from './close-wait'
import { pageUiOf } from './page-ui-notes'

/**
 * "Leave site?" on a tab of the user while a Full access agent closes or
 * leaves it. Nobody is asked there and the user's unsaved text is not the
 * agent's to lose, so Roo stays on the page: no box holds the tab, and the
 * agent goes on. When the user did ask to lose the text, the agent says so
 * with `dialog` and repeats its call.
 */

/** By browser and agent, the pages Roo stayed on, and which may be left now. */
const keptPages = new WeakMap<
  object,
  Map<string, Map<number, { mayLeave: boolean }>>
>()

function keptFor(
  session: object,
  callerId: string,
): Map<number, { mayLeave: boolean }> {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  const callers = keptPages.get(key) ?? new Map()
  keptPages.set(key, callers)
  const kept = callers.get(callerId) ?? new Map()
  callers.set(callerId, kept)
  return kept
}

/** The run is over, and with it what the user asked for in it. */
export function forgetKeptPages(session: object, callerId: string): void {
  keptFor(session, callerId).clear()
}

/**
 * The agent answers "leave" for a page Roo stayed on: the next call that
 * closes or leaves it goes through. False when Roo stayed on no such page.
 */
export function allowLeaving(
  session: BrowserSession,
  caller: TabCaller | undefined,
  pageId: number,
): boolean {
  const kept = caller && keptFor(session, caller.id).get(pageId)
  if (!kept) return false
  kept.mayLeave = true
  return true
}

export const stayedNote = (pageId: number) =>
  `Page ${pageId} is the user's own tab and holds text they have not saved, so Roo answered "Leave site?" with stay: the tab stays open with that text, and nothing waits for an answer. Leave it as it is and go on with your task. Only if the user explicitly asked to lose that text: call dialog with action="accept" and page=${pageId}, then this call again.`

/**
 * Answers the "Leave site?" that is open on a tab of the user. Undefined when
 * there is none, or when the answer is the agent's (its own page) or the
 * user's (outside Full access).
 */
export async function answerLeaveDialog(
  session: BrowserSession,
  caller: TabCaller | undefined,
  pageId: number,
): Promise<'left' | 'stayed' | undefined> {
  const tracker = pageUiOf(session)
  if (tracker?.pendingDialog(pageId)?.type !== 'beforeunload') return undefined
  const tabId = session.pages.getInfo(pageId)?.tabId
  if (!caller?.fullAccess || typeof tabId !== 'number') return undefined
  const ownership = tabOwnershipOf(session)
  if (ownership.openedBy(tabId, caller) || ownership.heldByOther(tabId, caller))
    return undefined
  const kept = keptFor(session, caller.id)
  const accept = kept.get(pageId)?.mayLeave === true
  try {
    const { session: page } = await session.pages.getSession(pageId, {
      allowUnresponsive: true,
    })
    await page.Page.handleJavaScriptDialog({ accept })
  } catch {
    // Answered or closed meanwhile; otherwise it still shows as open.
    return undefined
  }
  tracker.clearDialog(pageId)
  if (accept) kept.delete(pageId)
  else kept.set(pageId, { mayLeave: false })
  return accept ? 'left' : 'stayed'
}

/**
 * Closes a page. Returns why it is still open when it asks "Leave site?":
 * `hint` says who answers where Roo does not.
 */
export async function closeOrStay(
  session: BrowserSession,
  caller: TabCaller | undefined,
  pageId: number,
  hint: string,
): Promise<string | undefined> {
  try {
    await session.pages.close(pageId)
    return undefined
  } catch (error) {
    if (!(error instanceof PageStillOpenError) || !error.askingToLeave) {
      throw error
    }
    const answer = await answerLeaveDialog(session, caller, pageId)
    if (answer === 'stayed') return stayedNote(pageId)
    if (!answer) return `${error.message} ${hint}`
    const { open } = await waitForPagesClosed(session, [pageId])
    return open.length > 0
      ? new PageStillOpenError(pageId, false).message
      : undefined
  }
}

/** Tools that can make pages ask which their call does not name. */
const REACHES_OTHER_PAGES = new Set(['run', 'tab_groups', 'windows'])

/**
 * Answers the boxes a finished call left on the user's tabs, whatever it did
 * there (a link, a script, a new address, closing the window), and returns
 * what the agent should know. A box the user's own click opened meanwhile is
 * theirs.
 */
export async function answerLeaveDialogsOf(
  session: BrowserSession,
  caller: TabCaller,
  call: { tool: string; page: unknown; drives: boolean; startedAt: number },
): Promise<string[]> {
  if (!caller.fullAccess || call.tool === 'dialog') return []
  const ownership = tabOwnershipOf(session)
  const isFromAgent = ({ pageId, openedAt }: PendingDialog) => {
    const isReached = pageId === call.page || REACHES_OTHER_PAGES.has(call.tool)
    if (isReached && call.drives && openedAt >= call.startedAt) return true
    // A page may ask only a moment after the call that made it.
    const tabId = session.pages.getInfo(pageId)?.tabId
    return (
      typeof tabId === 'number' && ownership.actedAt(tabId, caller.id, openedAt)
    )
  }
  const notes: string[] = []
  for (const open of pageUiOf(session)?.pendingDialogs?.() ?? []) {
    if (open.type !== 'beforeunload' || !isFromAgent(open)) continue
    const answer = await answerLeaveDialog(session, caller, open.pageId)
    if (answer === 'stayed') notes.push(stayedNote(open.pageId))
    if (answer === 'left') {
      notes.push(
        `Page ${open.pageId} was left without saving, as you confirmed. Look at it, or at tabs list, before you go on.`,
      )
    }
  }
  return notes
}
