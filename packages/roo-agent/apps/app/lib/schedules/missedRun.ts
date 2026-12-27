import { localDay, localTimeOn } from './localDay'
import type { ScheduledJob, ScheduledJobRun } from './scheduleTypes'

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000

/**
 * Whether the startup catch-up should run `job` now: a run came due while the
 * browser was closed and nothing ran since: today for a daily job, in the last
 * 24 hours for the others. A time that passed before the task was made, edited
 * or resumed was never missed; `updatedAt` covers all three, and Roo's own
 * writes to it come with a run.
 */
export function missedRunDue(
  job: ScheduledJob,
  runs: readonly ScheduledJobRun[],
  now: Date,
): boolean {
  const updatedAt = new Date(job.updatedAt).getTime()
  // One in the future was written before the clock was set back.
  const setUpAt = updatedAt > now.getTime() ? 0 : updatedAt
  const own = runs.filter((run) => run.jobId === job.id)
  if (own.some((run) => run.status === 'running')) return false

  if (job.scheduleType === 'daily' && job.scheduleTime) {
    const today = localDay(now)
    const scheduledToday = localTimeOn(today, job.scheduleTime)
    if (now.getTime() < scheduledToday) return false
    if (setUpAt >= scheduledToday) return false
    // A flight makes days longer or shorter than 24 hours.
    if (job.daysRun) {
      const byHand = own.some(
        (run) =>
          run.status === 'completed' &&
          localDay(new Date(run.startedAt)) === today,
      )
      return !byHand && !job.daysRun.some((run) => run.day === today)
    }
    // Older jobs keep no per-day history: today's time counts as run only
    // when a run began at or after it.
    return !own.some(
      (run) => new Date(run.startedAt).getTime() >= scheduledToday,
    )
  }

  if (
    (job.scheduleType === 'hourly' || job.scheduleType === 'minutes') &&
    job.scheduleInterval
  ) {
    const intervalMs =
      job.scheduleInterval *
      (job.scheduleType === 'hourly' ? 3_600_000 : 60_000)
    const homeAt = job.homeSince ? Date.parse(job.homeSince) : Number.NaN
    const anchor = Math.min(
      Number.isFinite(homeAt) ? homeAt : setUpAt,
      now.getTime(),
    )
    const elapsed = now.getTime() - anchor
    if (elapsed < intervalMs) return false
    const latestDue = anchor + Math.floor(elapsed / intervalMs) * intervalMs
    return !own.some((run) => new Date(run.startedAt).getTime() >= latestDue)
  }

  const cutoff = now.getTime() - TWENTY_FOUR_HOURS_MS
  return !own.some((run) => new Date(run.startedAt).getTime() > cutoff)
}
