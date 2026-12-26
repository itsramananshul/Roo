import { describe, expect, it } from 'bun:test'
import {
  INITIAL_WATCH_POLL_STATE,
  planWatchNotifications,
  WATCH_CHANGE_OVERLAP_MS,
  WATCH_NOTIFY_INTERVAL_MS,
  type WatchPollState,
  watchChangesSince,
} from './watch-notifications'
import type { PageWatchChange } from './watches.api'

const MINUTE = 60_000

function change(
  checkId: string,
  watchId: string,
  checkedAt: number,
  notify = true,
): PageWatchChange {
  return {
    checkId,
    watchId,
    name: `Watch ${watchId}`,
    url: `https://example.com/${watchId}`,
    notify,
    checkedAt,
    diff: null,
  }
}

function poll(
  state: WatchPollState,
  changes: PageWatchChange[],
  serverNow: number,
  localNow = serverNow,
) {
  return planWatchNotifications({
    state,
    changes,
    serverNow,
    localNow,
    pageSize: 50,
  })
}

const started: WatchPollState = { ...INITIAL_WATCH_POLL_STATE, cursor: 0 }

describe('page watch notifications', () => {
  it('starts from now on the very first poll, announcing nothing', () => {
    expect(watchChangesSince(INITIAL_WATCH_POLL_STATE, 5_000)).toBe(5_000)
    const { notification, next } = poll(
      INITIAL_WATCH_POLL_STATE,
      [change('c1', 'w1', 4_000)],
      5_000,
    )
    expect(notification).toBeNull()
    expect(next.cursor).toBe(5_000)
  })

  it('rate-limits each watch to one notification per 15 minutes', () => {
    const first = poll(started, [change('c1', 'w1', MINUTE)], MINUTE)
    expect(first.notification?.kind).toBe('single')

    // A timestamp on the page changes every minute: no new notification...
    const second = poll(
      first.next,
      [change('c2', 'w1', 2 * MINUTE)],
      2 * MINUTE,
    )
    expect(second.notification).toBeNull()

    // ...until the window has passed.
    const later = MINUTE + WATCH_NOTIFY_INTERVAL_MS
    const third = poll(second.next, [change('c3', 'w1', later)], later)
    expect(third.notification?.kind).toBe('single')
  })

  it('still notifies after the clock is set back', () => {
    const wrongClock = 365 * 24 * 60 * MINUTE
    const first = poll(started, [change('c1', 'w1', wrongClock)], wrongClock)
    expect(first.notification?.kind).toBe('single')

    const second = poll(first.next, [change('c2', 'w1', MINUTE)], MINUTE)
    expect(second.notification?.kind).toBe('single')
  })

  it('groups changes to several watches in one poll into one notification', () => {
    const { notification } = poll(
      started,
      [
        change('c1', 'w1', MINUTE),
        change('c2', 'w2', MINUTE + 1),
        change('c3', 'w1', MINUTE + 2),
        change('c4', 'w3', MINUTE + 3, false),
      ],
      2 * MINUTE,
    )
    expect(notification?.kind).toBe('group')
    if (notification?.kind !== 'group') return
    expect(notification.changes.map((each) => each.checkId).sort()).toEqual([
      'c2',
      'c3',
    ])
  })

  it('re-reads an overlap window and skips checks already handled', () => {
    const first = poll(started, [change('c1', 'w1', 10 * MINUTE)], 10 * MINUTE)
    expect(watchChangesSince(first.next, 10 * MINUTE)).toBe(
      10 * MINUTE - WATCH_CHANGE_OVERLAP_MS,
    )

    // A check stamped before the last cursor but saved after that poll's
    // query: the overlap finds it; c1 comes back too but is not repeated.
    const lateWatch = poll(
      first.next,
      [
        change('c1', 'w1', 10 * MINUTE),
        change('late', 'w2', 10 * MINUTE - 500),
      ],
      11 * MINUTE,
    )
    expect(lateWatch.notification).toEqual({
      kind: 'single',
      change: change('late', 'w2', 10 * MINUTE - 500),
    })
  })

  it('pages through a full answer without the overlap', () => {
    const page = Array.from({ length: 50 }, (_, index) =>
      change(`c${index}`, 'w1', MINUTE + index),
    )
    const { next } = poll(started, page, 5 * MINUTE)
    expect(next.paging).toBe(true)
    expect(next.cursor).toBe(MINUTE + 49)
    expect(watchChangesSince(next, 5 * MINUTE)).toBe(MINUTE + 48)
  })
})
