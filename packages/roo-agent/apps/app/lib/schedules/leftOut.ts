import { storage } from '@wxt-dev/storage'
import { getNextScheduledTime } from './localDay'
import type { ScheduledJob } from './scheduleTypes'
import { scheduledSlot, slotDay, slotStart } from './slots'

/** An alarm this late was missed: Roo was closed or the computer asleep. */
export const MISSED_MS = 2 * 60_000
/** A missed run is left out when the next one comes this soon. */
const SOON_MS = 30 * 60_000

/**
 * The last missed run of a daily task that was left out because the next one
 * was minutes away. Kept until a run comes on time, also when Roo is closed:
 * only one is left out, or a task whose time is always just after Roo closes
 * would never run.
 */
interface LeftOut {
  slot: string
  /** When it was due (epoch ms). */
  at: number
  /** The run it was left out for is still to come. */
  waiting: boolean
}

const key = (jobId: string) => `local:scheduled-left-out:${jobId}` as const

const leftOut = (jobId: string) => storage.getItem<LeftOut>(key(jobId))

const remember = (jobId: string, run: LeftOut) =>
  storage.setItem(key(jobId), run)

export const forgetLeftOut = (jobId: string) => storage.removeItem(key(jobId))

/** Its run has been made up for, so only the next one matters now. */
export async function settleLeftOut(jobId: string): Promise<void> {
  const run = await leftOut(jobId)
  if (run?.waiting) await remember(jobId, { ...run, waiting: false })
}

export const isLeftOutWaiting = async (jobId: string): Promise<boolean> =>
  (await leftOut(jobId))?.waiting ?? false

function isDueSoon(job: ScheduledJob, now: Date): boolean {
  if (job.scheduleType !== 'daily' || !job.scheduleTime) return false
  const next = getNextScheduledTime(job.scheduleTime, now)
  return next - now.getTime() <= SOON_MS
}

/**
 * Whether to leave out a daily run that is about to start late, because the
 * next one is minutes away: the task would run twice in a row. Asked again
 * about the same run, the answer is the same.
 */
export async function leavesOut(
  job: ScheduledJob,
  slot: string,
  at: number,
  now: Date,
): Promise<boolean> {
  if (now.getTime() - at <= MISSED_MS) {
    await forgetLeftOut(job.id)
    return false
  }
  const before = await leftOut(job.id)
  const isAllowed = !before || (before.waiting && before.slot === slot)
  if (isAllowed && isDueSoon(job, now)) {
    await remember(job.id, { slot, at, waiting: true })
    return true
  }
  await settleLeftOut(job.id)
  return false
}

/**
 * The run that was left out, if the next one is no longer near: the task was
 * edited, or the time zone changed. It is given out only once.
 */
export async function takeLeftOut(
  job: ScheduledJob,
  now: Date,
): Promise<string | null> {
  const run = await leftOut(job.id)
  if (!run?.waiting) return null
  // Paused by the user, or the clock was set back to before it.
  if (!job.enabled || run.at > now.getTime()) {
    await forgetLeftOut(job.id)
    return null
  }
  if (isDueSoon(job, now)) return null
  await settleLeftOut(job.id)
  return isReplaced(job, run.slot, now) ? null : run.slot
}

/** Whether another day's run took its place, or its own day comes again. */
function isReplaced(job: ScheduledJob, slot: string, now: Date): boolean {
  const latest = job.scheduleType === 'daily' && scheduledSlot(job, now)
  if (!latest || latest === slot) return false
  const setUpAt = new Date(job.homeSince ?? job.createdAt).getTime()
  if (slotStart(latest) > setUpAt) return true
  return (slotDay(latest) ?? '') < (slotDay(slot) ?? '')
}
