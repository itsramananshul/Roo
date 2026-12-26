import { describe, expect, it } from 'bun:test'
import {
  INITIAL_WATCH_POLL_STATE,
  planWatchNotifications,
  WATCH_CHANGE_OVERLAP_MS,
  WATCH_NOTIFY_INTERVAL_MS,
  type WatchPollState,
  watchChangesQuery,
} from './watch-notifications'
import type { PageWatchChange } from './watches.api'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const PAGE_SIZE = 50

/** The server's table of checks. As there, a new row is the highest plus 1. */
function createServer() {
  let rows: Array<PageWatchChange & { changed: boolean }> = []
  const add = (
    checkId: string,
    watchId: string,
    checkedAt: number,
    { changed = true, notify = true } = {},
  ) => {
    rows.push({
      row: (rows.at(-1)?.row ?? 0) + 1,
      checkId,
      watchId,
      name: `Watch ${watchId}`,
      url: `https://example.com/${watchId}`,
      notify,
      checkedAt,
      diff: null,
      changed,
    })
  }
  return {
    add,
    removeWatch(watchId: string) {
      rows = rows.filter((each) => each.watchId !== watchId)
    },
    /** `whileAnswering` runs between the two reads of the server's route. */
    answer(
      query: ReturnType<typeof watchChangesQuery>,
      whileAnswering?: () => void,
    ) {
      const newestRows = Object.fromEntries(
        rows.map(({ watchId, row }) => [watchId, row]),
      )
      whileAnswering?.()
      const changes = rows
        .filter((each) => each.changed)
        .filter((each) =>
          'after' in query
            ? each.row > (query.after[each.watchId] ?? 0)
            : each.checkedAt > query.since,
        )
        .slice(0, PAGE_SIZE)
      return { changes, newestRows }
    },
  }
}

/** Returns a poll that gives the ids of the checks it announced. */
function createClient(
  server: ReturnType<typeof createServer>,
  start: WatchPollState = INITIAL_WATCH_POLL_STATE,
) {
  let state = start
  return (now: number, whileAnswering?: () => void): string[] => {
    const { notification, next } = planWatchNotifications({
      state,
      answer: server.answer(watchChangesQuery(state, now), whileAnswering),
      localNow: now,
      pageSize: PAGE_SIZE,
    })
    // As it is after being saved.
    state = JSON.parse(JSON.stringify(next))
    if (!notification) return []
    return notification.kind === 'single'
      ? [notification.change.checkId]
      : notification.changes.map((each) => each.checkId)
  }
}

describe('page watch notifications', () => {
  it('starts from now on the very first poll, announcing nothing', () => {
    const server = createServer()
    for (let i = 0; i < 70; i++) server.add(`old${i}`, `w${i % 3}`, i)
    const pollAt = createClient(server)
    expect(pollAt(MINUTE)).toEqual([])
    server.add('new', 'w1', MINUTE + 1)
    expect(pollAt(2 * MINUTE)).toEqual(['new'])
    expect(pollAt(30 * MINUTE)).toEqual([])
  })

  it('rate-limits each watch to one notification per 15 minutes', () => {
    const server = createServer()
    const pollAt = createClient(server)
    pollAt(0)
    server.add('c1', 'w1', MINUTE)
    expect(pollAt(MINUTE)).toEqual(['c1'])

    // A timestamp on the page changes every minute: no new notification...
    server.add('c2', 'w1', 2 * MINUTE)
    expect(pollAt(2 * MINUTE)).toEqual([])

    // ...until the window has passed.
    const later = MINUTE + WATCH_NOTIFY_INTERVAL_MS
    server.add('c3', 'w1', later)
    expect(pollAt(later)).toEqual(['c3'])
  })

  it('groups changes to several watches in one poll into one notification', () => {
    const server = createServer()
    const pollAt = createClient(server)
    pollAt(0)
    server.add('c1', 'w1', MINUTE)
    server.add('c2', 'w2', MINUTE + 1)
    server.add('c3', 'w1', MINUTE + 2)
    server.add('c4', 'w3', MINUTE + 3, { notify: false })
    expect(pollAt(2 * MINUTE).sort()).toEqual(['c2', 'c3'])
  })

  it('announces a check saved while the server was answering once', () => {
    const server = createServer()
    const pollAt = createClient(server)
    pollAt(0)
    server.add('w1-first', 'w1', 0, { changed: false })
    expect(pollAt(MINUTE, () => server.add('c1', 'w1', 30_000))).toEqual(['c1'])
    expect(pollAt(20 * MINUTE)).toEqual([])
    // Also when that was the very first answer.
    const another = createClient(server)
    expect(another(MINUTE, () => server.add('c2', 'w1', 30_000))).toEqual([])
    expect(another(2 * MINUTE)).toEqual(['c2'])
  })

  it('goes on with what did not fit into a full answer', () => {
    const server = createServer()
    const pollAt = createClient(server)
    pollAt(0)
    for (let i = 0; i < 70; i++) server.add(`c${i}`, `w${i}`, i)
    // Checks without a change take row numbers too.
    server.add('w0-down', 'w0', 80, { changed: false })
    expect(pollAt(MINUTE)).toHaveLength(PAGE_SIZE)
    server.add('w3-again', 'w3', 90)
    expect(pollAt(20 * MINUTE)).toEqual([
      ...Array.from({ length: 20 }, (_, index) => `c${index + 50}`),
      'w3-again',
    ])
    expect(pollAt(40 * MINUTE)).toEqual([])
  })

  it('announces changes that get the row numbers of a deleted watch', () => {
    const server = createServer()
    const pollAt = createClient(server)
    pollAt(0)
    server.add('kept', 'w1', 1)
    for (let i = 0; i < 5; i++) server.add(`gone${i}`, 'w2', 2 + i)
    pollAt(MINUTE)
    server.removeWatch('w2')
    server.add('after', 'w1', 20 * MINUTE)
    server.add('new watch', 'w3', 20 * MINUTE)
    expect(pollAt(20 * MINUTE)).toEqual(['after', 'new watch'])
    expect(pollAt(40 * MINUTE)).toEqual([])
  })

  describe('with the state of an older version', () => {
    const older = (cursor: number, handled: string[]): WatchPollState => ({
      cursor,
      seen: Object.fromEntries(handled.map((id) => [id, cursor])),
      lastNotifiedAt: {},
    })

    it('goes on where that version stopped', () => {
      const server = createServer()
      server.add('long ago', 'w1', DAY - 60 * MINUTE)
      server.add('handled', 'w1', DAY - 30_000)
      server.add('late', 'w2', DAY - 500)
      const state = older(DAY, ['handled'])
      expect(watchChangesQuery(state, DAY + MINUTE)).toEqual({
        since: DAY - WATCH_CHANGE_OVERLAP_MS,
      })
      const pollAt = createClient(server, state)
      expect(pollAt(DAY + MINUTE)).toEqual(['late'])
      expect(pollAt(DAY + 30 * MINUTE)).toEqual([])
    })

    it('announces more changes than fit into one answer', () => {
      const server = createServer()
      server.add('long ago', 'w69', DAY - 60 * MINUTE)
      for (let i = 0; i < 70; i++) server.add(`c${i}`, `w${i}`, DAY + i)
      const pollAt = createClient(server, older(DAY, []))
      expect(pollAt(DAY + MINUTE)).toHaveLength(PAGE_SIZE)
      expect(pollAt(DAY + 2 * MINUTE)).toHaveLength(20)
      expect(pollAt(DAY + 30 * MINUTE)).toEqual([])
    })
  })

  describe('when the computer clock is changed', () => {
    const ahead = 10 * DAY

    /** A watch with a change every 5 minutes up to `ahead`, all handled. */
    function withHistory(count: number, watches = 1) {
      const server = createServer()
      const pollAt = createClient(server)
      pollAt(ahead - (count + 1) * 5 * MINUTE)
      for (let i = count; i > 0; i--) {
        const at = ahead - i * 5 * MINUTE
        server.add(`old${i}`, `w${i % watches}`, at)
        pollAt(at)
      }
      return { server, pollAt }
    }

    it('back into the history: announces only what is found afterwards', () => {
      const { server, pollAt } = withHistory(24)
      const back = ahead - 60 * MINUTE
      for (let i = 0; i < 5; i++) expect(pollAt(back + i * MINUTE)).toEqual([])
      server.add('real', 'w0', back + 5 * MINUTE)
      expect(pollAt(back + 5 * MINUTE)).toEqual(['real'])
      // Nor when the clock reaches the old times again.
      for (let now = back + 6 * MINUTE; now < ahead + 9 * MINUTE; now += MINUTE)
        expect(pollAt(now)).toEqual([])
    })

    it('back and forward again after one poll', () => {
      const { server, pollAt } = withHistory(24, 4)
      const later = ahead + 20 * MINUTE
      expect(pollAt(later - DAY)).toEqual([])
      expect(pollAt(later + MINUTE)).toEqual([])
      server.add('real', 'w1', later + 5 * MINUTE)
      expect(pollAt(later + 5 * MINUTE)).toEqual(['real'])
    })

    it('back and forward again over more changes than one answer holds', () => {
      const { server, pollAt } = withHistory(140, 4)
      const later = ahead + 20 * MINUTE
      for (let i = 0; i < 30; i++)
        expect(pollAt(later - 3 * DAY + i * MINUTE)).toEqual([])
      server.add('behind', 'w2', later - 3 * DAY + 30 * MINUTE)
      expect(pollAt(later - 3 * DAY + 30 * MINUTE)).toEqual(['behind'])
      for (let i = 30; i < 35; i++)
        expect(pollAt(later + i * MINUTE)).toEqual([])
      server.add('real', 'w1', later + 35 * MINUTE)
      expect(pollAt(later + 35 * MINUTE)).toEqual(['real'])
    })

    it('does not hold a watch back for a notification in the future', () => {
      const server = createServer()
      const pollAt = createClient(server)
      const back = ahead - 3 * DAY
      pollAt(ahead - MINUTE)
      server.add('before', 'w1', ahead)
      expect(pollAt(ahead)).toEqual(['before'])

      expect(pollAt(back)).toEqual([])
      server.add('after', 'w1', back + MINUTE)
      expect(pollAt(back + MINUTE)).toEqual(['after'])
      // The usual limit counts from the new notification, also once the clock
      // is back at the time of the old one.
      server.add('soon', 'w1', back + 2 * MINUTE)
      expect(pollAt(back + 2 * MINUTE)).toEqual([])
      server.add('later', 'w1', ahead + MINUTE)
      expect(pollAt(ahead + MINUTE)).toEqual(['later'])
    })

    it('announces everything found before the first poll after it', () => {
      const server = createServer()
      const pollAt = createClient(server)
      const back = ahead - 3 * DAY
      pollAt(ahead)
      server.add('w1-before', 'w1', ahead + 1000)
      server.add('w2-before', 'w2', ahead + 1000)
      // The later of two changes to a watch, not the one with the later date.
      server.add('w1-after', 'w1', back + 1000)
      server.add('w3-after', 'w3', back + 2000)
      expect(pollAt(back + 20 * MINUTE).sort()).toEqual([
        'w1-after',
        'w2-before',
        'w3-after',
      ])
      expect(pollAt(back + 40 * MINUTE)).toEqual([])
    })
  })
})
