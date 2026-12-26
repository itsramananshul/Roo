import { logError } from '@/lib/log-error'
import {
  armedRun,
  forgetArmedRun,
  isOutOfPlace,
} from '@/lib/schedules/armedRun'
import {
  clearJobAlarm,
  createAlarmFromJob,
  isTooFarAhead,
} from '@/lib/schedules/createAlarmFromJob'
import { localDay, localTimeOn } from '@/lib/schedules/localDay'
import {
  DEFAULT_NOTIFY_ON_FAILURE,
  LONGEST_RETRY_MINUTES,
  parseRetryAlarm,
  parseWatchAlarm,
  WATCH_DELAY_MINUTES,
} from '@/lib/schedules/retry'
import type { ScheduledJob } from '@/lib/schedules/scheduleTypes'
import { dailySlot, slotStart } from '@/lib/schedules/slots'
import {
  listScheduledJobsOrNull,
  putScheduledJobRun,
} from '@/modules/schedules/schedules.api'
import { notifyRunFailed } from './scheduleNotifications'

export const JOB_ALARM_PREFIX = 'scheduled-job-'

/** How often alarms are compared with the computer's clock and time zone. */
export const CLOCK_CHECK_MS = 30_000
const DAY_MS = 24 * 60 * 60_000

/** A daily run that its own alarm did not start. */
interface MissedStart {
  trigger: 'missed'
  slot: string
  slotStart: number
}

interface ScheduleClockDeps {
  /** Asks the server for the run; null when another profile has it. */
  claimRun: (
    job: ScheduledJob,
    start: MissedStart & { patient: false },
  ) => Promise<{
    identity: { runId: string }
    report: () => Promise<void>
  } | null>
  /** Takes the job's occurrence at `now`; false when it already ran here. */
  claimSlot: (job: ScheduledJob, now: Date) => boolean
  runJob: (jobId: string, start: MissedStart & { dueAt: Date }) => Promise<void>
}

/** Keeps the alarms of tasks right when the clock or the time zone changes. */
export function createScheduleClock({
  claimRun,
  claimSlot,
  runJob,
}: ScheduleClockDeps) {
  /** Says that a day had no run, once for all open profiles. */
  const reportSkippedDay = async (
    job: ScheduledJob,
    slot: string,
    dueAt: number,
  ) => {
    const claim = await claimRun(job, {
      trigger: 'missed',
      slot,
      slotStart: dueAt,
      patient: false,
    })
    if (!claim) return
    const day = new Date(slotStart(slot)).toLocaleDateString('en', {
      month: 'long',
      day: 'numeric',
    })
    const message = `Did not run on ${day}: the time zone of this computer changed, and ${job.scheduleTime} was skipped that day.`
    const now = new Date().toISOString()
    const { runId } = claim.identity
    await putScheduledJobRun({
      id: runId,
      jobId: job.id,
      startedAt: now,
      completedAt: now,
      status: 'failed',
      result: message,
      error: message,
      attempt: 1,
    }).catch((error) => logError(error))
    await claim.report().catch((error) => logError(error))
    if (!(job.notifyOnFailure ?? DEFAULT_NOTIFY_ON_FAILURE)) return
    await notifyRunFailed({
      runId,
      jobName: job.name,
      error: message,
      attempts: 1,
    })
  }

  /**
   * The time zone changed while a daily task's alarm was waiting. Sets it for
   * the local time here, runs the task now if today's time was jumped over,
   * and says so if a whole day was.
   */
  const moveToLocalTime = async (job: ScheduledJob, now: Date) => {
    const time = job.scheduleTime
    const armed = await armedRun(job.id)
    if (!time || !armed) return
    await createAlarmFromJob(job)
    // Asleep or closed for longer, so not because of the time zone.
    const wasWaiting = armed.at > now.getTime() - DAY_MS
    const today = localDay(now)
    const runToday =
      armed.day <= today &&
      now.getTime() >= localTimeOn(today, time) &&
      claimSlot(job, now)
    if (armed.day < today && wasWaiting) {
      const skipped = dailySlot(armed.day, time)
      await reportSkippedDay(job, skipped, armed.at)
    }
    if (!runToday) return
    // Not awaited: it can take hours.
    runJob(job.id, {
      trigger: 'missed',
      dueAt: now,
      slot: dailySlot(today, time),
      slotStart: armed.at,
    }).catch((error) => logError(error))
  }

  /** Shortens a wait that got longer because the clock was set back. */
  const capWait = async (alarm: chrome.alarms.Alarm, now: Date) => {
    const { name, scheduledTime, periodInMinutes } = alarm
    let longest: number | undefined
    if (parseWatchAlarm(name)) longest = WATCH_DELAY_MINUTES
    else if (parseRetryAlarm(name)) longest = LONGEST_RETRY_MINUTES
    else if (name.startsWith(JOB_ALARM_PREFIX)) longest = periodInMinutes
    if (!longest) return
    if (scheduledTime <= now.getTime() + (longest + 1) * 60_000) return
    await chrome.alarms.create(name, {
      delayInMinutes: longest,
      periodInMinutes,
    })
  }

  /** The daily tasks whose alarm no longer is for their local time. */
  const jobsToAlign = async (now: Date) => {
    const daily: string[] = []
    for (const alarm of await chrome.alarms.getAll()) {
      const jobId = alarm.name.startsWith(JOB_ALARM_PREFIX)
        ? alarm.name.slice(JOB_ALARM_PREFIX.length)
        : null
      const armed = jobId ? await armedRun(jobId) : null
      if (!jobId || !armed) await capWait(alarm, now)
      else if (isOutOfPlace(armed) || isTooFarAhead(armed, now)) {
        daily.push(jobId)
      }
    }
    return daily
  }

  /**
   * Chrome's alarms are moments: they do not move when the time zone changes,
   * and wait far too long after the clock was set back.
   */
  const alignAlarms = async () => {
    const now = new Date()
    const daily = await jobsToAlign(now)
    if (daily.length === 0) return
    const jobs = await listScheduledJobsOrNull()
    // Not reachable: the alarms stay out of place, so the next look finds them.
    if (jobs === null) return
    for (const jobId of daily) {
      const job = jobs.find((each) => each.id === jobId)
      // Changed or deleted from another profile meanwhile.
      if (!job) await clearJobAlarm(jobId)
      else if (job.scheduleType !== 'daily') await forgetArmedRun(jobId)
      else if (!job.enabled) await createAlarmFromJob(job)
      else await moveToLocalTime(job, now).catch((error) => logError(error))
    }
  }

  let aligning: Promise<void> | undefined
  const followClock = () => {
    aligning ??= alignAlarms()
      .catch((error) => logError(error))
      .finally(() => {
        aligning = undefined
      })
    return aligning
  }

  /**
   * Whether a daily alarm was set for another time since it went off, or will
   * be once the server can be reached: that alarm does the run.
   */
  const isReplaced = async (jobId: string, alarm: chrome.alarms.Alarm) => {
    const armed = await armedRun(jobId).catch((error) => logError(error))
    if (!armed) return false
    return armed.at > alarm.scheduledTime || isOutOfPlace(armed)
  }

  return { followClock, isReplaced }
}
