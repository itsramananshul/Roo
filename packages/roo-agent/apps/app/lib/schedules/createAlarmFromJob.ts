import { type ArmedRun, forgetArmedRun, rememberArmedRun } from './armedRun'
import { localDay } from './localDay'
import type { ScheduledJob } from './scheduleTypes'

/**
 * The next local wall-clock occurrence of `HH:MM` after `now`. Built from the
 * calendar date, not by adding 24 hours, so it stays on the same local time
 * across a daylight-saving change.
 */
export const getNextScheduledTime = (
  timeString: string,
  now: Date = new Date(),
): number => {
  const [hours, minutes] = timeString.split(':').map(Number)
  const scheduled = new Date(now.getTime())

  scheduled.setHours(hours, minutes, 0, 0)

  // If time has passed today, schedule for tomorrow
  if (scheduled.getTime() <= now.getTime()) {
    scheduled.setDate(scheduled.getDate() + 1)
    scheduled.setHours(hours, minutes, 0, 0)
  }

  return scheduled.getTime()
}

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

export const createAlarmFromJob = async (job: ScheduledJob) => {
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
  } else if (job.scheduleType === 'hourly' && job.scheduleInterval) {
    const intervalInMinutes = job.scheduleInterval * 60
    time = {
      delayInMinutes: intervalInMinutes,
      periodInMinutes: intervalInMinutes,
    }
  } else if (job.scheduleType === 'minutes' && job.scheduleInterval) {
    time = {
      delayInMinutes: job.scheduleInterval,
      periodInMinutes: job.scheduleInterval,
    }
  }
  if (time) {
    await chrome.alarms.create(alarmName, time)
  }
}

export const clearJobAlarm = async (jobId: string) => {
  await chrome.alarms.clear(`scheduled-job-${jobId}`)
  await forgetArmedRun(jobId)
}
