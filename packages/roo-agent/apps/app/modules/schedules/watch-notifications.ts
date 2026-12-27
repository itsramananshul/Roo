import type {
  PageWatchChange,
  PageWatchChangesAnswer,
  PageWatchChangesQuery,
  PageWatchRows,
} from './watches.api'

/**
 * Which page-watch changes become system notifications, and where the next
 * poll resumes. Pure, so the background poller only does I/O.
 *
 * What is new is decided by the order checks were added in, never by their
 * dates: the computer clock can be set back or forward at any time, and a
 * check is saved a moment after the time it carries. The state holds, for each
 * watch, the row of the last check handled. Rows are kept per watch because
 * only those are sure to go up: deleting a watch can free the highest row
 * numbers, and checks of other watches then get them again.
 *
 * Throttling: every change stays in the watch's history on the server, but a
 * watch notifies at most once per WATCH_NOTIFY_INTERVAL_MS, and changes to
 * several watches in one poll share a single notification.
 */

/** Re-read window before the time an older version stopped at. */
export const WATCH_CHANGE_OVERLAP_MS = 2 * 60_000
/** At most one notification per watch in this window. */
export const WATCH_NOTIFY_INTERVAL_MS = 15 * 60_000

export interface WatchPollState {
  /**
   * watchId -> row of its last handled check. Missing before the first poll
   * and in states saved by older versions.
   */
  handled?: PageWatchRows
  /** watchId -> local time of that watch's last notification. */
  lastNotifiedAt: Record<string, number>
  /** Only from older versions: server time their next poll read from. */
  cursor?: number | null
  /** Only from older versions: checks handled around `cursor`, by id. */
  seen?: Record<string, number>
}

export const INITIAL_WATCH_POLL_STATE: WatchPollState = { lastNotifiedAt: {} }

export type WatchNotification =
  | { kind: 'single'; change: PageWatchChange }
  | { kind: 'group'; changes: PageWatchChange[] }

/** What to ask the server for. */
export function watchChangesQuery(
  state: WatchPollState,
  now: number,
): PageWatchChangesQuery {
  if (state.handled) return { after: state.handled }
  if (state.cursor == null) return { since: now }
  return { since: Math.max(0, state.cursor - WATCH_CHANGE_OVERLAP_MS) }
}

/** A notification in the future was shown before the clock was set back. */
function notifiedRecently(at: number | undefined, localNow: number): boolean {
  return (
    at !== undefined &&
    at <= localNow &&
    localNow - at < WATCH_NOTIFY_INTERVAL_MS
  )
}

/**
 * The last handled row of every watch after this answer. A full answer may
 * have left out changes, all of them after its last one: rows beyond that are
 * not handled yet.
 */
function handledRows(
  state: WatchPollState,
  { changes, newestRows }: PageWatchChangesAnswer,
  pageSize: number,
): PageWatchRows {
  const last = changes.at(-1)
  const full = last !== undefined && changes.length >= pageSize
  const handled: PageWatchRows = {}
  for (const [watchId, newest] of Object.entries(newestRows)) {
    handled[watchId] = full
      ? Math.min(newest, Math.max(state.handled?.[watchId] ?? 0, last.row))
      : newest
  }
  // A check can be saved after `newestRows` was read and still be returned.
  for (const { watchId, row } of changes) {
    handled[watchId] = Math.max(handled[watchId] ?? 0, row)
  }
  return handled
}

export function planWatchNotifications(input: {
  state: WatchPollState
  answer: PageWatchChangesAnswer
  /** Local clock, for the per-watch rate limit. */
  localNow: number
  pageSize: number
}): { notification: WatchNotification | null; next: WatchPollState } {
  const { state, answer, localNow, pageSize } = input
  const firstPoll = !state.handled && state.cursor == null
  const fresh = firstPoll
    ? []
    : answer.changes.filter(({ checkId }) => !(checkId in (state.seen ?? {})))

  // The newest change per watch that may notify now; they come in order.
  const latestByWatch = new Map<string, PageWatchChange>()
  for (const change of fresh) {
    if (!change.notify) continue
    if (notifiedRecently(state.lastNotifiedAt[change.watchId], localNow)) {
      continue
    }
    latestByWatch.set(change.watchId, change)
  }
  const notifying = [...latestByWatch.values()]
  const notification: WatchNotification | null =
    notifying.length === 0
      ? null
      : notifying.length === 1
        ? { kind: 'single', change: notifying[0] as PageWatchChange }
        : { kind: 'group', changes: notifying }

  const lastNotifiedAt: Record<string, number> = {}
  for (const [watchId, at] of Object.entries(state.lastNotifiedAt)) {
    if (notifiedRecently(at, localNow)) lastNotifiedAt[watchId] = at
  }
  for (const change of notifying) lastNotifiedAt[change.watchId] = localNow

  return {
    notification,
    next: {
      // The first poll starts from now, so its history counts as handled.
      handled: firstPoll
        ? answer.newestRows
        : handledRows(state, answer, pageSize),
      lastNotifiedAt,
    },
  }
}

/**
 * Keeps the previous state of watches whose notification another profile is
 * showing, so their changes stay unhandled here until the claim settles while
 * the granted watches advance.
 */
export function keepWaitingWatches(
  previous: WatchPollState,
  next: WatchPollState,
  watchIds: ReadonlySet<string>,
): WatchPollState {
  if (watchIds.size === 0) return next
  const handled = { ...next.handled }
  const lastNotifiedAt = { ...next.lastNotifiedAt }
  for (const watchId of watchIds) {
    const row = previous.handled?.[watchId]
    if (row === undefined) delete handled[watchId]
    else handled[watchId] = row
    const at = previous.lastNotifiedAt[watchId]
    if (at === undefined) delete lastNotifiedAt[watchId]
    else lastNotifiedAt[watchId] = at
  }
  return { ...next, handled, lastNotifiedAt }
}
