import type { PageWatchChange } from './watches.api'

/**
 * Which page-watch changes become system notifications, and where the next
 * poll resumes. Pure, so the background poller only does I/O.
 *
 * Cursor: the server stamps a check with the time it finished and saves it a
 * moment later, so a check finishing just before a poll can be saved after
 * the poll's query ran, with a `checkedAt` below the `now` that poll returned.
 * Each poll therefore re-reads a short overlap window before the cursor and
 * drops checks it has already seen, by check id.
 *
 * Throttling: every change stays in the watch's history on the server, but a
 * watch notifies at most once per WATCH_NOTIFY_INTERVAL_MS, and changes to
 * several watches in one poll share a single notification.
 *
 * Clock set back: changes found before that carry times still to come, so
 * every poll returns them until the clock gets there. The first poll after it
 * announces what is new as usual; later polls only mark them as seen. Changes
 * found after it can carry times before the cursor, so a poll also asks for
 * everything added since the last row the previous one saw.
 */

/** Re-read window before the cursor; far longer than a check's save takes. */
export const WATCH_CHANGE_OVERLAP_MS = 2 * 60_000
/** At most one notification per watch in this window. */
export const WATCH_NOTIFY_INTERVAL_MS = 15 * 60_000

export interface WatchPollState {
  /** Server clock the next poll reads from; null before the first poll. */
  cursor: number | null
  /** Last check row at that poll; missing in states saved by older versions. */
  lastRow?: number
  /** The last poll filled a page: resume at the cursor, without overlap. */
  paging: boolean
  /** checkId -> checkedAt of changes already handled inside the overlap. */
  seen: Record<string, number>
  /** watchId -> local time of that watch's last notification. */
  lastNotifiedAt: Record<string, number>
}

export const INITIAL_WATCH_POLL_STATE: WatchPollState = {
  cursor: null,
  paging: false,
  seen: {},
  lastNotifiedAt: {},
}

export type WatchNotification =
  | { kind: 'single'; change: PageWatchChange }
  | { kind: 'group'; changes: PageWatchChange[] }

/** The `since` to ask the server for. */
export function watchChangesSince(state: WatchPollState, now: number): number {
  if (state.cursor === null) return now
  // Paging: one millisecond back keeps checks sharing the page's last stamp.
  if (state.paging) return Math.max(0, state.cursor - 1)
  return Math.max(0, state.cursor - WATCH_CHANGE_OVERLAP_MS)
}

/**
 * Found before the clock was set back. The margin covers a correction too
 * small to put the cursor in the future.
 */
function isDatedAhead(change: PageWatchChange, serverNow: number): boolean {
  return change.checkedAt > serverNow + WATCH_CHANGE_OVERLAP_MS
}

/** Whether `a` was found after `b`, also when the clock was set back between. */
function isNewer(
  a: PageWatchChange,
  b: PageWatchChange,
  serverNow: number,
): boolean {
  const aheadA = isDatedAhead(a, serverNow)
  if (aheadA !== isDatedAhead(b, serverNow)) return !aheadA
  return a.checkedAt >= b.checkedAt
}

/** A notification in the future was shown before the clock was set back. */
function notifiedRecently(at: number | undefined, localNow: number): boolean {
  return (
    at !== undefined &&
    at <= localNow &&
    localNow - at < WATCH_NOTIFY_INTERVAL_MS
  )
}

export function planWatchNotifications(input: {
  state: WatchPollState
  changes: readonly PageWatchChange[]
  /** `now` from the server's answer. */
  serverNow: number
  /** `lastRow` from the server's answer. */
  lastRow: number
  /** Local clock, for the per-watch rate limit. */
  localNow: number
  pageSize: number
}): { notification: WatchNotification | null; next: WatchPollState } {
  const { state, changes, serverNow, lastRow, localNow, pageSize } = input
  const firstPoll = state.cursor === null
  const fresh = changes.filter((change) => !(change.checkId in state.seen))
  const clockJustSetBack = state.cursor !== null && state.cursor > serverNow
  const announceable = clockJustSetBack
    ? fresh
    : fresh.filter((change) => !isDatedAhead(change, serverNow))

  // The newest change per watch that may notify now.
  const latestByWatch = new Map<string, PageWatchChange>()
  if (!firstPoll) {
    for (const change of announceable) {
      if (!change.notify) continue
      if (notifiedRecently(state.lastNotifiedAt[change.watchId], localNow)) {
        continue
      }
      const current = latestByWatch.get(change.watchId)
      if (!current || isNewer(change, current, serverNow)) {
        latestByWatch.set(change.watchId, change)
      }
    }
  }
  const notifying = [...latestByWatch.values()]
  const notification: WatchNotification | null =
    notifying.length === 0
      ? null
      : notifying.length === 1
        ? { kind: 'single', change: notifying[0] as PageWatchChange }
        : { kind: 'group', changes: notifying }

  // When a poll hits the per-request cap, resume after the last change
  // returned rather than skipping the rest. A page that already reaches past
  // now holds every current change: the rest is from before the clock was set
  // back.
  const last = changes.at(-1)
  const paging =
    changes.length >= pageSize &&
    last !== undefined &&
    !isDatedAhead(last, serverNow)
  const cursor = paging ? last.checkedAt : serverNow

  const seenFloor = cursor - 2 * WATCH_CHANGE_OVERLAP_MS
  const seen: Record<string, number> = {}
  for (const [checkId, checkedAt] of Object.entries(state.seen)) {
    if (checkedAt >= seenFloor) seen[checkId] = checkedAt
  }
  for (const change of fresh) seen[change.checkId] = change.checkedAt

  const lastNotifiedAt: Record<string, number> = {}
  for (const [watchId, at] of Object.entries(state.lastNotifiedAt)) {
    if (notifiedRecently(at, localNow)) lastNotifiedAt[watchId] = at
  }
  for (const change of notifying) lastNotifiedAt[change.watchId] = localNow

  return {
    notification,
    next: { cursor, lastRow, paging, seen, lastNotifiedAt },
  }
}
