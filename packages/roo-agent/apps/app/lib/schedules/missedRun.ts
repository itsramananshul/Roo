import type { ScheduledJob, ScheduledJobRun } from './scheduleTypes'

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000

/**
 * Whether the startup catch-up should run `job` now: a run came due while the
 * browser was closed and nothing ran in the last 24 hours. A time that passed
 * before the task was made, edited or resumed was never missed; `updatedAt`
 * covers all three, and Roo's own writes to it come with a run.
 */
export function missedRunDue(
  job: ScheduledJob,
  runs: readonly ScheduledJobRun[],
  now: Date,
): boolean {
  const setUpAt = new Date(job.updatedAt).getTime()
  const own = runs.filter((run) => run.jobId === job.id)
  const cutoff = now.getTime() - TWENTY_FOUR_HOURS_MS
  if (own.some((run) => new Date(run.startedAt).getTime() > cutoff)) {
    return false
  }
  if (own.some((run) => run.status === 'running')) return false

  if (job.scheduleType === 'daily' && job.scheduleTime) {
    const [hours, minutes] = job.scheduleTime.split(':').map(Number)
    const scheduledToday = new Date(now.getTime())
    scheduledToday.setHours(hours, minutes, 0, 0)
    if (now.getTime() < scheduledToday.getTime()) return false
    if (setUpAt >= scheduledToday.getTime()) return false
  }

  if (
    (job.scheduleType === 'hourly' || job.scheduleType === 'minutes') &&
    job.scheduleInterval
  ) {
    const intervalMs =
      job.scheduleInterval *
      (job.scheduleType === 'hourly' ? 3_600_000 : 60_000)
    if (now.getTime() - setUpAt < intervalMs) return false
  }
  return true
}
