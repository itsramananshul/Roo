import type { ScheduledJob } from './scheduleTypes'

/**
 * The scheduled occurrence a firing at `now` belongs to, or null for a job
 * with no schedule. A daily job's slot is the latest local `HH:MM` at or
 * before `now`; an interval job's slot counts whole intervals since it was
 * created.
 */
export function scheduledSlot(job: ScheduledJob, now: Date): string | null {
  if (job.scheduleType === 'daily' && job.scheduleTime) {
    const [hours, minutes] = job.scheduleTime.split(':').map(Number)
    const slot = new Date(now.getTime())
    slot.setHours(hours, minutes, 0, 0)
    if (slot.getTime() > now.getTime()) {
      slot.setDate(slot.getDate() - 1)
      slot.setHours(hours, minutes, 0, 0)
    }
    return `daily:${slot.getTime()}`
  }
  if (
    (job.scheduleType === 'hourly' || job.scheduleType === 'minutes') &&
    job.scheduleInterval
  ) {
    const intervalMs =
      job.scheduleInterval *
      (job.scheduleType === 'hourly' ? 3_600_000 : 60_000)
    const createdAt = new Date(job.createdAt).getTime()
    return `every:${Math.floor((now.getTime() - createdAt) / intervalMs)}`
  }
  return null
}

/**
 * At browser start the job's own alarm and the missed-run catch-up can both
 * decide to run the same occurrence. Each automatic run claims its job and
 * slot first; the second claim for the same pair is refused. The check and
 * the write are synchronous, so two callers can never both win.
 */
export function createSlotClaims() {
  const claimed = new Map<string, string>()
  return {
    claim(job: ScheduledJob, now: Date = new Date()): boolean {
      const slot = scheduledSlot(job, now)
      if (slot === null) return true
      if (claimed.get(job.id) === slot) return false
      claimed.set(job.id, slot)
      return true
    },
  }
}
