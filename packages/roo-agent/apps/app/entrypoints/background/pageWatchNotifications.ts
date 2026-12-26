import { storage } from '@wxt-dev/storage'
import { logError } from '@/lib/log-error'
import {
  INITIAL_WATCH_POLL_STATE,
  planWatchNotifications,
  type WatchPollState,
  watchChangesSince,
} from '@/modules/schedules/watch-notifications'
import { listPageWatchChanges } from '@/modules/schedules/watches.api'
import { summarizeDiff } from '@/modules/schedules/watches.helpers'
import {
  notifyWatchChanged,
  notifyWatchesChanged,
  registerScheduleNotificationClicks,
} from './scheduleNotifications'

/**
 * Turns page-watch changes into system notifications.
 *
 * The server checks watches on its own (lib/watches/watch-runner.ts); this
 * side only asks it, once a minute on a chrome.alarm, which checks changed
 * since the last poll. The cursor is the server's clock, re-read with a short
 * overlap and de-duplicated by check id (a check can be saved just after the
 * query that should have seen it), and persisted so a suspended or restarted
 * worker neither re-announces old changes nor skips new ones. On the very
 * first poll there is no cursor yet, so it starts from now instead of
 * replaying history. Which changes notify (one per watch per 15 minutes, one
 * grouped notification when several watches changed) is decided in
 * modules/schedules/watch-notifications.ts.
 *
 * Chrome runs alarms by the computer clock. After the clock is set back, no
 * alarm of this extension goes off until it reaches the old time again or the
 * browser restarts, not even a new alarm. So a timer in the worker, which does
 * not depend on the clock, polls whenever the alarm stays away. (The ask_user
 * stream keeps the worker running while the server is up.) The alarm is saved
 * with its old time, so it is also replaced, for after a restart.
 */

const POLL_ALARM = 'page-watches-poll'
const POLL_PERIOD_MS = 60_000
/** The server's per-request cap (MAX_CHANGES_PER_POLL in watch-store.ts). */
const CHANGES_PAGE_SIZE = 50

/** Cursor of the previous version, read once to carry it over. */
const legacyCursorStorage = storage.defineItem<number | null>(
  'local:page-watch-changes-since',
  { fallback: null },
)

const pollStateStorage = storage.defineItem<WatchPollState | null>(
  'local:page-watch-poll-state',
  { fallback: null },
)

async function loadPollState(): Promise<WatchPollState> {
  const saved = await pollStateStorage.getValue()
  if (saved) return saved
  const legacyCursor = await legacyCursorStorage.getValue()
  return { ...INITIAL_WATCH_POLL_STATE, cursor: legacyCursor }
}

let polling = false

async function pollChanges(): Promise<void> {
  if (polling) return
  polling = true
  try {
    const state = await loadPollState()
    const { changes, now, lastRow } = await listPageWatchChanges(
      watchChangesSince(state, Date.now()),
      state.lastRow,
    )
    const { notification, next } = planWatchNotifications({
      state,
      changes,
      serverNow: now,
      lastRow,
      localNow: Date.now(),
      pageSize: CHANGES_PAGE_SIZE,
    })
    // Saved first: a notification that fails to show is not worth a repeat.
    await pollStateStorage.setValue(next)
    if (notification?.kind === 'single') {
      const { change } = notification
      await notifyWatchChanged({
        watchId: change.watchId,
        checkId: change.checkId,
        name: change.name,
        summary: summarizeDiff(change.diff),
      })
    } else if (notification?.kind === 'group') {
      await notifyWatchesChanged({
        groupId: String(now),
        names: notification.changes.map((each) => each.name),
      })
    }
  } catch (error) {
    // The server is often not up yet right after browser start; the next
    // minute's poll retries with the same cursor.
    if (!(error instanceof TypeError)) logError(error)
  } finally {
    polling = false
  }
}

/** Creates the alarm when it is missing or due later than it can be. */
async function ensurePollAlarm(): Promise<void> {
  const existing = await chrome.alarms.get(POLL_ALARM)
  if (existing && existing.scheduledTime <= Date.now() + POLL_PERIOD_MS) return
  await chrome.alarms.create(POLL_ALARM, {
    periodInMinutes: POLL_PERIOD_MS / 60_000,
  })
}

export function pageWatchNotifications(): void {
  registerScheduleNotificationClicks()
  // performance.now() goes on evenly when the clock is changed.
  let lastAlarmAt = performance.now()
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== POLL_ALARM) return
    lastAlarmAt = performance.now()
    void pollChanges()
  })
  void ensurePollAlarm()
  setInterval(() => {
    if (performance.now() - lastAlarmAt < 1.5 * POLL_PERIOD_MS) return
    void ensurePollAlarm()
    void pollChanges()
  }, POLL_PERIOD_MS)
}
