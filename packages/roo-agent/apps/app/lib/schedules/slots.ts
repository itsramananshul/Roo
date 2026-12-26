import { localDay, localTimeOn } from './localDay'
import type { ScheduledJob } from './scheduleTypes'

/**
 * The scheduled occurrence a firing at `now` belongs to, or null for a job
 * with no schedule. A daily job's slot is the latest local `HH:MM` at or
 * before `now`, named after that local day: it stays the same day in every
 * time zone. An interval job's slot is the whole interval that `now` falls
 * in, counted from when the job was last set up, like the alarm of the profile
 * that did it. The name holds the interval and the time it began, so a changed
 * schedule never reuses the name of an earlier occurrence.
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
    return dailySlot(localDay(slot), job.scheduleTime)
  }
  if (
    (job.scheduleType === 'hourly' || job.scheduleType === 'minutes') &&
    job.scheduleInterval
  ) {
    const minutes =
      job.scheduleInterval * (job.scheduleType === 'hourly' ? 60 : 1)
    const intervalMs = minutes * 60_000
    const setUpAt = new Date(job.homeSince ?? job.createdAt).getTime()
    const passed = Math.floor((now.getTime() - setUpAt) / intervalMs)
    return `${minutes}m-${setUpAt + passed * intervalMs}`
  }
  return null
}

/** The occurrence of a daily job on that local day. */
export const dailySlot = (day: string, time: string) =>
  `daily-${time.replace(':', '')}-${day}`

const DAILY_SLOT = /^daily-(\d\d)(\d\d)-(\d{4}-\d\d-\d\d)$/

/** The local day a daily job's slot is for. */
export const slotDay = (slot: string) => DAILY_SLOT.exec(slot)?.[3]

/** When the occurrence a slot names began (epoch ms). */
export function slotStart(slot: string): number {
  const daily = DAILY_SLOT.exec(slot)
  if (daily) return localTimeOn(daily[3], `${daily[1]}:${daily[2]}`)
  return Number(slot.slice(slot.lastIndexOf('-') + 1))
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
