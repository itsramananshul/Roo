import { type ArmedRun, forgetArmedRun, rememberArmedRun } from './armedRun'
import { forgetLeftOut } from './leftOut'
import { getNextScheduledTime, localDay } from './localDay'
import type { ScheduledJob } from './scheduleTypes'

/**
 * Whether a daily job's pending alarm is set for the wrong local time, e.g. a
 * 24-hour period that crossed a daylight-saving change. An alarm already due
 * is left to fire.
 */
export const isDailyAlarmMisaligned = (
  job: ScheduledJob,
  scheduledTime: number,
  now: Date = new Date(),
): boolean => {
  if (job.scheduleType !== 'daily' || !job.scheduleTime) return false
  if (scheduledTime <= now.getTime()) return false
  return scheduledTime !== getNextScheduledTime(job.scheduleTime, now)
}

/** Whether an earlier run comes first now: the clock was set back. */
export const isTooFarAhead = ({ time, at }: ArmedRun, now: Date): boolean =>
  at > now.getTime() && at !== getNextScheduledTime(time, now)

export const createAlarmFromJob = async (
  job: ScheduledJob,
  now: Date = new Date(),
) => {
  const alarmName = `scheduled-job-${job.id}`

  let time: chrome.alarms.AlarmCreateInfo | undefined

  if (job.scheduleType === 'daily' && job.scheduleTime) {
    // A fixed 24-hour period drifts an hour at each daylight-saving change,
    // so each firing re-creates this alarm for the next local occurrence
    // (scheduledJobRuns). The period is only a fallback in case that fails.
    const when = getNextScheduledTime(job.scheduleTime)
    time = { when, periodInMinutes: 24 * 60 }
    // First: the alarm can go off right away.
    await rememberArmedRun(job.id, {
      day: localDay(when),
      time: job.scheduleTime,
      at: when,
    })
  } else if (
    (job.scheduleType === 'hourly' || job.scheduleType === 'minutes') &&
    job.scheduleInterval
  ) {
    const intervalInMinutes =
      job.scheduleInterval * (job.scheduleType === 'hourly' ? 60 : 1)
    const intervalMs = intervalInMinutes * 60_000
    const nowMs = now.getTime()
    // Wait again from an edit or resume, otherwise count from the last run.
    const starts = [
      job.lastRunAt ? Date.parse(job.lastRunAt) : Number.NaN,
      job.homeSince ? Date.parse(job.homeSince) : Number.NaN,
    ].filter(Number.isFinite)
    const createdAt = Date.parse(job.createdAt)
    if (starts.length === 0 && Number.isFinite(createdAt)) {
      starts.push(createdAt)
    }
    const base = starts.length > 0 ? Math.max(...starts) : nowMs
    let due = base + intervalMs
    if (due <= nowMs) {
      due += (Math.floor((nowMs - due) / intervalMs) + 1) * intervalMs
    }
    const delayInMinutes = Math.max(
      1 / 60_000,
      Math.min(intervalInMinutes, (due - nowMs) / 60_000),
    )
    time = {
      delayInMinutes,
      periodInMinutes: intervalInMinutes,
    }
  }
  if (time) {
    if (job.scheduleType !== 'daily') await forgetArmedRun(job.id)
    await chrome.alarms.create(alarmName, time)
  }
}

/** For a task that was paused or deleted. */
export const clearJobAlarm = async (jobId: string) => {
  await chrome.alarms.clear(`scheduled-job-${jobId}`)
  await forgetArmedRun(jobId)
  await forgetLeftOut(jobId)
}
