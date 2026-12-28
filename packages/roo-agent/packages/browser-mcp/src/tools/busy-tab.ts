import type { BrowserSession } from '@roo/browser-core/core/session'
import type { TabClaim } from '@roo/browser-core/core/tab-ownership'

/**
 * A tab of the user that another chat's agent works in. In Full access the
 * agent waits for it instead of asking the user, who could only say "wait"
 * too. The waiting ends: a chat can hold a tab for as long as its run lasts.
 */

/** Overridable in tests only. */
export const busyTabTiming = {
  /** From the first refusal until the agent is told to go on without the tab. */
  giveUpMs: 20 * 60_000,
  /** How long one `wait` call lasts before it reports back. */
  checkInMs: 5 * 60_000,
  pollMs: 500,
}

/** By browser and agent, since when each page was refused to it. */
const refusedSince = new WeakMap<object, Map<string, Map<number, number>>>()

function refusalsOf(session: object): Map<string, Map<number, number>> {
  const key =
    ((session as { protocol?: unknown }).protocol as object | undefined) ??
    session
  const refusals = refusedSince.get(key) ?? new Map()
  refusedSince.set(key, refusals)
  return refusals
}

/** Whether `claim` is on a tab of the user, not on one its agent opened. */
export function isUsersTab(claim: TabClaim): boolean {
  return claim.fullAccess === true || claim.handedOver === true
}

/** How long the page has been refused to the caller, counting from now on. */
function refusedForMs(
  session: BrowserSession,
  callerId: string,
  pageId: number,
): number {
  const refusals = refusalsOf(session)
  const mine = refusals.get(callerId) ?? new Map<number, number>()
  refusals.set(callerId, mine)
  const since = mine.get(pageId) ?? Date.now()
  mine.set(pageId, since)
  return Date.now() - since
}

/** What to do about a tab that is in use, and whether to go on waiting. */
export function busyTabAdvice(
  session: BrowserSession,
  callerId: string,
  pageId: number,
): { isOver: boolean; text: string } {
  const waitedMs = refusedForMs(session, callerId, pageId)
  if (waitedMs < busyTabTiming.giveUpMs) {
    return {
      isOver: false,
      text: `Do not ask the user to sign in or to free the page. Do the other parts of your task first, then call wait with page=${pageId} and for="free": it returns once that chat is done there, and you go on in page ${pageId}.`,
    }
  }
  const minutes = Math.max(1, Math.round(waitedMs / 60_000))
  return {
    isOver: true,
    text: `It has been in use for ${minutes} minute${minutes === 1 ? '' : 's'} since you first needed it. Stop waiting for it and do not ask the user. Finish everything that works without it, then end, and say plainly what is not done and that another chat was still working in that tab.`,
  }
}

/** The caller has the page, or it is free: a later wait counts anew. */
export function endTabWait(
  session: BrowserSession,
  callerId: string,
  pageId: number,
): void {
  refusalsOf(session).get(callerId)?.delete(pageId)
}

/** The run is over: the next one may wait again. */
export function forgetTabWaits(session: object, callerId: string): void {
  refusalsOf(session).delete(callerId)
}
