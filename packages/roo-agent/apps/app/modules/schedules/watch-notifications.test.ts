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
  lastRow = 0,
) {
  return planWatchNotifications({
    state,
    changes,
    serverNow,
    lastRow,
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

  describe('after the computer clock was set back', () => {
    const DAY = 24 * 60 * MINUTE
    const ahead = 10 * DAY
    const back = 7 * DAY

    /** Polls a server holding `rows` in the order added, 50 per answer. */
    function client(rows: PageWatchChange[], start: WatchPollState) {
      let state = start
      return (now: number): string[] => {
        const since = watchChangesSince(state, now)
        const answer = rows
          .filter(
            (row, index) =>
              row.checkedAt > since ||
              (state.lastRow !== undefined && index + 1 > state.lastRow),
          )
          .sort((a, b) => a.checkedAt - b.checkedAt)
          .slice(0, 50)
        const { notification, next } = poll(
          state,
          answer,
          now,
          now,
          rows.length,
        )
        state = next
        if (!notification) return []
        return notification.kind === 'single'
          ? [notification.change.checkId]
          : notification.changes.map((each) => each.checkId)
      }
    }

    it('does not hold a watch back for a notification in the future', () => {
      const rows = [change('before', 'w1', ahead)]
      const pollAt = client(rows, { ...started, cursor: ahead - MINUTE })
      expect(pollAt(ahead)).toEqual(['before'])

      expect(pollAt(back)).toEqual([])
      rows.push(change('after', 'w1', back + MINUTE))
      expect(pollAt(back + MINUTE)).toEqual(['after'])
      // The usual limit counts from the new notification, also once the clock
      // is back at the time of the old one.
      rows.push(change('soon', 'w1', back + 2 * MINUTE))
      expect(pollAt(back + 2 * MINUTE)).toEqual([])
      rows.push(change('later', 'w1', ahead + MINUTE))
      expect(pollAt(ahead + MINUTE)).toEqual(['later'])
    })

    it('does not announce the changes from before again', () => {
      const rows = Array.from({ length: 30 }, (_, index) =>
        change(`old${index}`, 'w1', ahead - (30 - index) * MINUTE),
      )
      const pollAt = client(rows, { ...started, cursor: ahead - 31 * MINUTE })
      expect(pollAt(ahead)).toEqual(['old29'])
      expect(pollAt(back)).toEqual([])
      expect(pollAt(back + MINUTE)).toEqual([])
      rows.push(change('after', 'w1', back + 2 * MINUTE))
      expect(pollAt(back + 2 * MINUTE)).toEqual(['after'])
      // Nor when the clock reaches their times.
      for (let now = ahead - 32 * MINUTE; now <= ahead + MINUTE; now += MINUTE)
        expect(pollAt(now)).toEqual([])
    })

    it('announces what was found long before the first poll after it', () => {
      const rows = [change('before', 'w1', ahead)]
      const pollAt = client(rows, { ...started, cursor: ahead - MINUTE })
      expect(pollAt(ahead)).toEqual(['before'])
      rows.push(change('after', 'w2', back + MINUTE))
      expect(pollAt(back + 20 * MINUTE)).toEqual(['after'])
      rows.push(change('next', 'w3', back + 21 * MINUTE))
      expect(pollAt(back + 21 * MINUTE)).toEqual(['next'])
      expect(pollAt(back + 22 * MINUTE)).toEqual([])
    })

    it('pages through more than one answer of such changes', () => {
      const rows = [change('before', 'w', ahead)]
      const pollAt = client(rows, { ...started, cursor: ahead - MINUTE })
      pollAt(ahead)
      for (let i = 0; i < 70; i++)
        rows.push(change(`c${i}`, `w${i}`, back + i * 1000))
      const announced = [
        ...pollAt(back + 20 * MINUTE),
        ...pollAt(back + 21 * MINUTE),
        ...pollAt(back + 22 * MINUTE),
      ]
      expect(announced).toEqual(rows.slice(1).map((row) => row.checkId))
    })

    it('shows the later of two changes to a watch, not the later date', () => {
      const rows = [change('seen', 'w2', ahead)]
      const pollAt = client(rows, { ...started, cursor: ahead - MINUTE })
      pollAt(ahead)
      rows.push(change('before', 'w1', ahead + 1000))
      rows.push(change('after', 'w1', back + 1000))
      expect(pollAt(back + MINUTE)).toEqual(['after'])
    })

    it('still announces a change found just before the clock was set back', () => {
      const rows = [change('last', 'w1', ahead + 1000)]
      const pollAt = client(rows, { ...started, cursor: ahead })
      expect(pollAt(back)).toEqual(['last'])
    })

    it('still announces a change when the clock is put right by seconds', () => {
      const rows = [change('c1', 'w1', ahead + 50_000)]
      const pollAt = client(rows, { ...started, cursor: ahead })
      expect(pollAt(ahead + 30_000)).toEqual(['c1'])
    })

    it('does not page through the changes from before', () => {
      const rows = Array.from({ length: 400 }, (_, index) =>
        change(`old${index}`, `w${index % 8}`, ahead - (400 - index) * MINUTE),
      )
      const pollAt = client(rows, { ...started, cursor: ahead })
      pollAt(back)
      pollAt(back + MINUTE)
      for (let i = 2; i < 12; i++) {
        const now = back + i * MINUTE
        rows.push(change(`new${i}`, `n${i}`, now - 1000))
        expect(pollAt(now)).toEqual([`new${i}`])
      }
    })
  })
})
