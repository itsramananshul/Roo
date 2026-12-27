import { storage } from '@wxt-dev/storage'
import { logError } from '@/lib/log-error'
import {
  INITIAL_WATCH_POLL_STATE,
  keepWaitingWatches,
  planWatchNotifications,
  type WatchPollState,
  watchChangesQuery,
} from '@/modules/schedules/watch-notifications'
import {
  acknowledgeWatchNotifications,
  claimWatchNotifications,
  listPageWatchChanges,
} from '@/modules/schedules/watches.api'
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
 * since the last poll. The last check handled of each watch is persisted, so a
 * suspended or restarted worker neither re-announces old changes nor skips new
 * ones. The very first poll starts from now instead of replaying history.
 * Which changes are new, and which of them notify (one per watch per 15
 * minutes, one grouped notification when several watches changed), is decided
 * in modules/schedules/watch-notifications.ts.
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

/** New for every start of this profile's background worker. */
const workerId = crypto.randomUUID()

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
    const answer = await listPageWatchChanges(
      watchChangesQuery(state, Date.now()),
    )
    const now = Date.now()
    const { notification, next } = planWatchNotifications({
      state,
      answer,
      localNow: now,
      pageSize: CHANGES_PAGE_SIZE,
    })
    if (!notification) {
      await pollStateStorage.setValue(next)
      return
    }
    const changes =
      notification.kind === 'single'
        ? [notification.change]
        : notification.changes
    const refs = changes.map(({ watchId, checkId }) => ({ watchId, checkId }))
    const statuses = await claimWatchNotifications(workerId, refs)
    const statusOf = (checkId: string) => statuses[checkId] ?? 'granted'
    const granted = changes.filter(
      ({ checkId }) => statusOf(checkId) === 'granted',
    )
    const waitingWatches = new Set(
      changes
        .filter(({ checkId }) => statusOf(checkId) === 'wait')
        .map(({ watchId }) => watchId),
    )
    if (granted.length === 1) {
      const change = granted[0]
      if (change) {
        await notifyWatchChanged({
          watchId: change.watchId,
          checkId: change.checkId,
          name: change.name,
          summary: summarizeDiff(change.diff),
        })
      }
    } else if (granted.length > 1) {
      await notifyWatchesChanged({
        groupId: String(now),
        names: granted.map((each) => each.name),
      })
    }
    if (granted.length > 0) {
      try {
        await acknowledgeWatchNotifications(
          workerId,
          granted.map(({ watchId, checkId }) => ({ watchId, checkId })),
        )
      } catch (error) {
        if (!(error instanceof TypeError)) logError(error)
      }
    }
    await pollStateStorage.setValue(
      keepWaitingWatches(state, next, waitingWatches),
    )
  } catch (error) {
    // The server is often not up yet right after browser start; the next
    // minute's poll asks for the same changes again.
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
