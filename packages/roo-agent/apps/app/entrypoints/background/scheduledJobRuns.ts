import { NOBODY_ANSWERED_TEXT } from '@roo/shared/constants/tool-results'
import { logError } from '@/lib/log-error'
import { onScheduleMessage } from '@/lib/messaging/schedules/scheduleMessages'
import {
  armedRun,
  forgetArmedRun,
  isOutOfPlace,
} from '@/lib/schedules/armedRun'
import {
  clearJobAlarm,
  createAlarmFromJob,
  getNextScheduledTime,
  isDailyAlarmMisaligned,
  isTooFarAhead,
} from '@/lib/schedules/createAlarmFromJob'
import { getChatServerResponse } from '@/lib/schedules/getChatServerResponse'
import { localDay } from '@/lib/schedules/localDay'
import { missedRunDue } from '@/lib/schedules/missedRun'
import {
  clearRetryAlarms,
  DEFAULT_MAX_RETRIES,
  DEFAULT_NOTIFY_ON_FAILURE,
  LONGEST_RETRY_MINUTES,
  nextRetryAttempt,
  parseRetryAlarm,
  parseWatchAlarm,
  planUnreachableRetry,
  REPORT_ALARM,
  REPORT_DELAY_MINUTES,
  type RetryAlarm,
  retryAlarmName,
  retryDelayMinutes,
  WATCH_DELAY_MINUTES,
  watchAlarmName,
} from '@/lib/schedules/retry'
import { ALREADY_RUNNING_MESSAGE } from '@/lib/schedules/runError'
import { RunStoppedError } from '@/lib/schedules/runStopped'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import {
  createSlotClaims,
  dailySlot,
  scheduledSlot,
  slotDay,
  slotStart,
} from '@/lib/schedules/slots'
import { thisWorker } from '@/lib/schedules/thisWorker'
import type { RunIdentity } from '@/modules/schedules/schedules.api'
import {
  announceScheduledRuns,
  claimScheduledRun,
  listRunsWithLiveIdsOrNull,
  listScheduledJobRunsOrNull,
  listScheduledJobsOrNull,
  putScheduledJob,
  putScheduledJobRun,
  reportScheduledRunOutcome,
  stopScheduledJobRun,
  TaskGoneError,
} from '@/modules/schedules/schedules.api'
import { applyLastRunAt } from '@/modules/schedules/schedules.helpers'
import {
  notifyRunFailed,
  registerScheduleNotificationClicks,
} from './scheduleNotifications'

const INTERRUPTED_MESSAGE =
  'Interrupted: the browser closed or restarted during this run'

/**
 * Runs this worker is executing, by run id. It is the only evidence that a
 * 'running' row is still alive: the owner forbids timeouts on agent work, so a
 * run is never failed for taking long, only for having no live controller here
 * (its worker died with the browser). Entries are added before the row is
 * written, so the orphan sweep can never see a just-started run without one.
 */
const runAbortControllers = new Map<string, AbortController>()

/**
 * Every run id this worker started, kept after the run ends. The sweep lists
 * rows and then writes; a run of ours that finishes in between has already
 * dropped its controller but must not be overwritten as interrupted, so "ours"
 * rather than "live right now" is what exempts a row.
 */
const runsStartedHere = new Set<string>()

/** The job of each live run, so a cancel can drop that job's pending retries. */
const runJobIds = new Map<string, string>()

/** The chat of each live run, so a cancel can end the agent working in it. */
const runConversationIds = new Map<string, string>()

/**
 * Ends of runs the server has not heard of yet, by run id. A request can be
 * refused, as on a computer going to sleep, and until the server hears of the
 * end it shows the run as going.
 */
const unsentReports = new Map<string, () => Promise<void>>()

/** One automatic run per job and scheduled occurrence (alarm vs catch-up). */
const slotClaims = createSlotClaims()

type RunUpdates = Partial<Omit<ScheduledJobRun, 'id' | 'jobId' | 'startedAt'>>

interface RunStart {
  attempt?: number
  /** The run that failed, when this is a retry. */
  retryOf?: string
  /**
   * What started it: its own alarm, the startup catch-up, or another look at
   * an occurrence that a different open profile had. Absent for a retry and
   * for a run the user started.
   */
  trigger?: 'alarm' | 'missed' | 'watch'
  /** When the firing this run belongs to was; absent when the user started it. */
  dueAt?: Date
  /** The occurrence, when it is known already; else it follows from `dueAt`. */
  slot?: string
  /** When it was due, if that is not the slot's local time today. */
  slotStart?: number
  /** Only says that nothing ran, so it has no part in the task's real runs. */
  noteOnly?: boolean
  /** False to be told at once rather than wait for another open profile. */
  patient?: boolean
}

const JOB_ALARM_PREFIX = 'scheduled-job-'

/** How often alarms are compared with the computer's clock and time zone. */
const CLOCK_CHECK_MS = 30_000

/** An alarm this late was missed: Roo was closed or the computer asleep. */
const MISSED_MS = 2 * 60_000
/** A missed run is left out when the next one comes this soon. */
const SOON_MS = 30 * 60_000

/** Alarms can go off a little late. */
const WATCH_MARGIN_MS = 15_000

/** Whether there is time to ask again before `slot` is over. */
function canWait(job: ScheduledJob, slot: string): boolean {
  const next = Date.now() + WATCH_DELAY_MINUTES * 60_000 + WATCH_MARGIN_MS
  return scheduledSlot(job, new Date(next)) === slot
}

/** How long to wait between two looks for the server; doubles up to the max. */
const SERVER_WAIT_MS = 250
const SERVER_WAIT_MAX_MS = 5_000

/**
 * Resolves once the server answers. The launcher starts it after the browser,
 * so it is never there yet when the browser starts. Each look calls an
 * extension API for the server's address, which keeps this worker alive.
 */
async function serverAnswers(): Promise<void> {
  let delayMs = SERVER_WAIT_MS
  while ((await listScheduledJobsOrNull()) === null) {
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    delayMs = Math.min(delayMs * 2, SERVER_WAIT_MAX_MS)
  }
}

/**
 * Whether the next daily run is minutes away. One missed earlier is not made up
 * for then: the task would run twice in a row, and the next one is on time.
 */
function isDueSoon(job: ScheduledJob, now: Date): boolean {
  if (job.scheduleType !== 'daily' || !job.scheduleTime) return false
  const next = getNextScheduledTime(job.scheduleTime, now)
  return next - now.getTime() <= SOON_MS
}

/** The server could not be reached, so no run row could be written. */
class ServerUnreachableError extends Error {
  constructor() {
    super('Cannot reach the Roo server to load the job')
    this.name = 'ServerUnreachableError'
  }
}

/*
 * Lifecycle of one scheduled firing:
 *
 *   alarm `scheduled-job-<id>` / "Run now"   alarm `scheduled-retry:<n>:<id>`
 *                 \                              /
 *                  executeScheduledJob(jobId, start)
 *                  asks the server first: another open profile may have the
 *                  run ── then alarm `scheduled-watch:<slot>:<id>` asks again
 *                  every minute, and takes over if that profile goes away
 *                  writes run row (attempt = n), streams the chat
 *                        |                 |
 *                    completed           failed ── cancelled by user ── stop
 *              (server diffs it         |
 *               against the last)       ├─ attempts left → one-shot retry alarm
 *                                       └─ final → system notification
 */
export const scheduledJobRuns = async () => {
  registerScheduleNotificationClicks()

  // Every read below distinguishes an unreachable server from an empty list.
  // Treating the two alike would look like "nothing is scheduled": alarms would
  // not be rebuilt on startup and schedules would quietly stop firing, with no
  // failed run to show for it. The startup pass waits for the server first.
  const recoverOrphanedRuns = async () => {
    const loaded = await listRunsWithLiveIdsOrNull()
    if (loaded === null) return
    // Another open profile may be doing it right now.
    const live = new Set(loaded.liveRunIds)

    const orphaned = loaded.runs.filter(
      (run) =>
        run.status === 'running' &&
        !live.has(run.id) &&
        !runAbortControllers.has(run.id) &&
        !runsStartedHere.has(run.id),
    )

    for (const run of orphaned) {
      await putScheduledJobRun({
        ...run,
        status: 'failed',
        completedAt: new Date().toISOString(),
        result: INTERRUPTED_MESSAGE,
        error: INTERRUPTED_MESSAGE,
      })
    }
  }

  const syncAlarmState = async () => {
    const loaded = await listScheduledJobsOrNull()
    if (loaded === null) return
    const jobs = loaded.filter((each) => each.enabled)

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i]
      const alarmName = `scheduled-job-${job.id}`
      const existingAlarm = await chrome.alarms.get(alarmName)

      const isFromOlderVersion =
        job.scheduleType === 'daily' &&
        existingAlarm !== undefined &&
        existingAlarm.scheduledTime > Date.now() &&
        !(await armedRun(job.id))
      if (
        !existingAlarm ||
        isFromOlderVersion ||
        isDailyAlarmMisaligned(job, existingAlarm.scheduledTime)
      ) {
        await createAlarmFromJob(job)
      }
    }
  }

  // Takes the run rather than its id: the caller already holds it, and merging
  // locally avoids re-reading a list to update one row.
  const updateJobRun = async (run: ScheduledJobRun, updates: RunUpdates) => {
    const { toolCalls, ...rest } = updates
    // Saved without the tool details rather than not at all.
    await putScheduledJobRun({ ...run, ...updates }).catch((error) => {
      // Its history went with it: there is nothing to come back for.
      if (error instanceof TaskGoneError) return
      if (!toolCalls) throw error
      return putScheduledJobRun({ ...run, ...rest })
    })
  }

  /**
   * Tells the server what it has not heard yet, and comes back in a minute for
   * what still does not arrive. The alarm is set first: a request can also hang.
   * Sending something twice does no harm.
   */
  const sendReports = async () => {
    if (unsentReports.size === 0) return
    await chrome.alarms.create(REPORT_ALARM, {
      delayInMinutes: REPORT_DELAY_MINUTES,
    })
    await Promise.all(
      [...unsentReports].map(([runId, send]) =>
        send()
          .then(() => unsentReports.delete(runId))
          .catch((error) => logError(error)),
      ),
    )
    if (unsentReports.size === 0) await chrome.alarms.clear(REPORT_ALARM)
  }

  /** Each part is sent until it arrived, whatever becomes of the other. */
  const reportEnd = async (
    runId: string,
    ...parts: Array<() => Promise<void>>
  ) => {
    const unsent = new Set(parts)
    unsentReports.set(runId, async () => {
      const sent = await Promise.allSettled(
        [...unsent].map((part) => part().then(() => unsent.delete(part))),
      )
      const failed = sent.find((each) => each.status === 'rejected')
      if (failed) throw failed.reason
    })
    await sendReports()
  }

  // Takes an id, not the job: a snapshot captured before the run would be
  // minutes stale by the time this writes, and putting it back would revert any
  // edit made while the run was going.
  const updateJobLastRunAt = async (jobId: string) => {
    const jobs = await listScheduledJobsOrNull()
    if (jobs === null) return

    const updated = applyLastRunAt(jobs, jobId, new Date().toISOString())
    if (updated) await putScheduledJob(updated)
  }

  /** Its stream just ends, also when it was stopped from another profile. */
  const wasStopped = async (runId: string) =>
    (await listRunsWithLiveIdsOrNull())?.stoppedRunIds.includes(runId) ?? false

  /**
   * After a failed attempt: schedule the next one, or, when this was the last
   * (or the user cancelled), raise the failure notification if the job wants
   * it. Re-reads the job so an edit made during the run (fewer retries, alerts
   * off) is honoured. Returns the minutes until the next attempt, if any.
   */
  const handleFailure = async (
    job: ScheduledJob,
    run: ScheduledJobRun,
    errorMessage: string,
    cancelled: boolean,
    dueAt: Date | undefined,
    slot: string | undefined,
  ): Promise<number | undefined> => {
    const jobs = await listScheduledJobsOrNull()
    const latest = jobs ? jobs.find((each) => each.id === job.id) : job
    // Deleted during the run: nothing to retry or to report.
    if (!latest) return
    const attempt = run.attempt ?? 1
    const next = nextRetryAttempt({
      failedAttempt: attempt,
      maxRetries: latest.maxRetries,
      // It would only ask again, and nobody is there.
      cancelled: cancelled || errorMessage === NOBODY_ANSWERED_TEXT,
    })
    if (next !== null) {
      // The policy rides along so a retry that finds the server down can
      // still count itself against the right limit.
      const delayInMinutes = retryDelayMinutes(attempt)
      await chrome.alarms.create(
        retryAlarmName(job.id, next, {
          retryOf: run.id,
          maxRetries: latest.maxRetries ?? DEFAULT_MAX_RETRIES,
          notifyOnFailure: latest.notifyOnFailure ?? DEFAULT_NOTIFY_ON_FAILURE,
          dueAt: dueAt?.getTime(),
          slot,
        }),
        { delayInMinutes },
      )
      return delayInMinutes
    }
    if (cancelled) return
    if (!(latest.notifyOnFailure ?? DEFAULT_NOTIFY_ON_FAILURE)) return
    await notifyRunFailed({
      runId: run.id,
      jobName: latest.name,
      error: errorMessage,
      attempts: attempt,
    })
  }

  /**
   * Asks the server whether this profile does the run. Null when it does not:
   * the occurrence is done, the task's last run is still going, or another open
   * profile has it and this one asks again in a minute. Throws instead for a
   * run the user started, so that the page can say so.
   */
  const claimRun = async (
    job: ScheduledJob,
    { attempt = 1, retryOf, trigger, dueAt, ...start }: RunStart,
  ) => {
    const slot = start.slot ?? (dueAt && scheduledSlot(job, dueAt)) ?? undefined
    const identity: RunIdentity = {
      runId: crypto.randomUUID(),
      conversationId: crypto.randomUUID(),
      startedAt: Date.now(),
      attempt,
    }
    // Every profile's daily alarm goes off together, so one wait is enough for
    // the profile that should have the run. Interval alarms do not.
    const patient =
      start.patient !== false &&
      slot !== undefined &&
      canWait(job, slot) &&
      (trigger !== 'watch' || job.scheduleType !== 'daily')

    const ask = async () => {
      const worker = await thisWorker()
      const answer = await claimScheduledRun(job.id, {
        ...worker,
        ...identity,
        retryOf,
        slot,
        slotStart:
          start.slotStart ?? (slot === undefined ? undefined : slotStart(slot)),
        day: slot && slotDay(slot),
        again: trigger === 'watch',
        noteOnly: start.noteOnly,
        patient,
      })
      return { ...answer, profileId: worker.profileId }
    }
    const refused = () => {
      if (!trigger && attempt === 1) throw new Error(ALREADY_RUNNING_MESSAGE)
      return null
    }
    const answer = await ask().catch((error) => logError(error))
    // If the server cannot answer, run: a double is better than a silent miss.
    // Not beside a run of this very profile, though.
    if (!answer && [...runJobIds.values()].includes(job.id)) return refused()
    if (!answer) {
      return { identity, slot, resume: false, report: async () => {} }
    }
    if (answer.state === 'busy' && slot) await watchOccurrence(job.id, slot)
    if (answer.state !== 'granted') return refused()

    const { run, resumed, profileId } = answer
    return {
      identity: run,
      slot,
      resume: resumed,
      report: (failed: boolean, retryAt?: number) =>
        reportScheduledRunOutcome(job.id, {
          slot,
          profileId,
          runId: run.runId,
          attempt: run.attempt,
          failed,
          retryInMinutes:
            retryAt && Math.max(0, (retryAt - Date.now()) / 60_000),
        }),
    }
  }

  const watchOccurrence = (jobId: string, slot: string) =>
    chrome.alarms.create(watchAlarmName(jobId, slot), {
      delayInMinutes: WATCH_DELAY_MINUTES,
    })

  const executeScheduledJob = async (
    jobId: string,
    start: RunStart = {},
  ): Promise<void> => {
    const { trigger, dueAt } = start
    const jobs = await listScheduledJobsOrNull()
    if (jobs === null) throw new ServerUnreachableError()

    const job = jobs.find((each) => each.id === jobId)
    if (!job) {
      throw new Error(`Job not found: ${jobId}`)
    }

    // Claimed before any await, so the alarm and the catch-up cannot both
    // start this occurrence.
    const claimed =
      dueAt && !start.slot && (trigger === 'alarm' || trigger === 'missed')
        ? slotClaims.claim(job, dueAt)
        : true
    if (trigger === 'alarm' && job.enabled && job.scheduleType === 'daily') {
      // Re-arm from the local clock, not a fixed 24-hour period, so a
      // daylight-saving change does not move the run by an hour.
      await createAlarmFromJob(job).catch((error) => logError(error))
      if (dueAt && isDueSoon(job, dueAt)) return
    }
    if (!claimed) return

    // Until the server hears of its end, the last run holds up this one.
    await sendReports()
    const claim = await claimRun(job, start)
    if (!claim) return
    const { identity, resume } = claim
    // It goes on, so what this profile last said about it no longer counts.
    unsentReports.delete(identity.runId)

    const jobRun: ScheduledJobRun = {
      id: identity.runId,
      jobId,
      startedAt: new Date(identity.startedAt).toISOString(),
      status: 'running',
      attempt: identity.attempt,
    }
    const abortController = new AbortController()
    runsStartedHere.add(jobRun.id)
    runAbortControllers.set(jobRun.id, abortController)
    runJobIds.set(jobRun.id, jobId)
    runConversationIds.set(jobRun.id, identity.conversationId)

    let end: RunUpdates
    let failure: { message: string; cancelled: boolean } | null = null
    try {
      // Trimming to the per-job cap happens on the server, so creating a run
      // does not have to rewrite the job's whole history to stay bounded.
      await putScheduledJobRun(jobRun)
      const response = await getChatServerResponse({
        message: job.query,
        conversationId: identity.conversationId,
        resume,
        signal: abortController.signal,
        providerId: job.providerId,
      })

      end = {
        status: 'completed',
        completedAt: new Date().toISOString(),
        result: response.text,
        finalResult: response.finalResult,
        executionLog: response.executionLog,
        toolCalls: response.toolCalls,
      }
    } catch (e) {
      const cancelled =
        abortController.signal.aborted ||
        e instanceof RunStoppedError ||
        (await wasStopped(jobRun.id))
      const message = cancelled
        ? 'Cancelled by user'
        : e instanceof Error
          ? e.message
          : String(e)
      failure = { message, cancelled }
      end = {
        status: 'failed',
        completedAt: new Date().toISOString(),
        result: message,
        error: message,
      }
    } finally {
      runAbortControllers.delete(jobRun.id)
      runJobIds.delete(jobRun.id)
      runConversationIds.delete(jobRun.id)
    }

    const retryInMinutes =
      failure &&
      (await handleFailure(
        job,
        jobRun,
        failure.message,
        failure.cancelled,
        dueAt,
        claim.slot,
      ).catch((error) => {
        logError(error)
        return undefined
      }))
    const retryAt = retryInMinutes
      ? Date.now() + retryInMinutes * 60_000
      : undefined
    // The work is done: a result that cannot be saved must not count as a
    // failed run, or the retries would do the task again.
    await reportEnd(
      jobRun.id,
      () => updateJobRun(jobRun, end),
      () => claim.report(failure !== null && !failure.cancelled, retryAt),
    )
    await updateJobLastRunAt(jobId).catch((error) => logError(error))
  }

  /**
   * A retry that could not even load its job (server down) never reaches
   * handleFailure, so the chain is continued here: the next attempt within
   * the job's retries, or the failure notification after the last.
   */
  const handleUnreachableRetry = async (retry: RetryAlarm) => {
    const plan = planUnreachableRetry(retry)
    if (plan.kind === 'retry') {
      await chrome.alarms.create(
        retryAlarmName(retry.jobId, plan.attempt, {
          retryOf: retry.retryOf,
          maxRetries: retry.maxRetries,
          notifyOnFailure: retry.notifyOnFailure,
          dueAt: retry.dueAt,
          slot: retry.slot,
        }),
        { delayInMinutes: plan.delayInMinutes },
      )
      return
    }
    if (!plan.notify) return
    await notifyRunFailed({
      // No run row could be written; the id only has to be unique.
      runId: `unreachable-${retry.jobId}-${retry.attempt}`,
      // The job's name lives on the server that could not be reached.
      jobName: 'Roo server unreachable',
      error: 'The Roo server could not be reached, so the task did not run.',
      attempts: retry.attempt,
    })
  }

  const announceRuns = async (jobs: ScheduledJob[], now: Date) => {
    const upcoming = jobs.flatMap((job) => {
      const slot = scheduledSlot(job, now)
      return slot === null ? [] : [{ jobId: job.id, slot }]
    })
    await thisWorker()
      .then((worker) => announceScheduledRuns(worker, upcoming))
      .catch((error) => logError(error))
  }

  let runningMissedJobs = false

  const runMissedJobs = async () => {
    if (runningMissedJobs) return
    runningMissedJobs = true

    try {
      const loadedJobs = await listScheduledJobsOrNull()
      const runs = await listScheduledJobRunsOrNull()
      if (loadedJobs === null || runs === null) return

      const now = new Date()
      const missed = loadedJobs.filter(
        (job) => job.enabled && missedRunDue(job, runs, now),
      )
      if (missed.length === 0) return

      // The last one can be hours away. Without this, another open profile
      // would do it by then, without the apps connected here.
      await announceRuns(missed, now)
      // An alarm that went off before the server was up left a retry, which
      // would do the task a second time.
      for (const job of missed) {
        await clearRetryAlarms(job.id).catch((error) => logError(error))
      }
      for (const job of missed) {
        // One that was deleted meanwhile must not keep the rest from running.
        await executeScheduledJob(job.id, {
          trigger: 'missed',
          dueAt: new Date(),
        }).catch((error) => logError(error))
      }
      await announceRuns([], now)
    } finally {
      runningMissedJobs = false
    }
  }

  /**
   * Asks again for an occurrence another profile had. Its own next firing
   * replaces it, and so does an edit that starts the wait again.
   */
  const lookAgain = async (jobId: string, slot: string) => {
    const now = new Date()
    const jobs = await listScheduledJobsOrNull()
    if (jobs === null) {
      await watchOccurrence(jobId, slot)
      return
    }
    const job = jobs.find((each) => each.id === jobId)
    if (!job?.enabled || scheduledSlot(job, now) !== slot) return
    // In another time zone than now that day's run was at another moment.
    const ranAt = job.daysRun?.find(({ day }) => day === slotDay(slot))?.at
    const began = Math.min(slotStart(slot), ranAt ?? Number.POSITIVE_INFINITY)
    // The server forgets who ran what when it restarts; the history does not.
    const runs = await listScheduledJobRunsOrNull()
    const ran = runs?.some(
      (run) =>
        run.jobId === jobId &&
        run.status === 'completed' &&
        Date.parse(run.startedAt) >= began,
    )
    if (ran) return
    await executeScheduledJob(jobId, { trigger: 'watch', dueAt: now })
  }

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
      noteOnly: true,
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
    await claim.report(false).catch((error) => logError(error))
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
   * the local time here. Runs the task now if today's time was jumped over, or
   * if a run was missed, and says so if a whole day was jumped over.
   */
  const moveToLocalTime = async (job: ScheduledJob, now: Date) => {
    const time = job.scheduleTime
    const armed = await armedRun(job.id)
    if (!time || !armed) return
    await createAlarmFromJob(job)
    const today = localDay(now)
    // The latest time that has come here, today or yesterday.
    const slot = scheduledSlot(job, now)
    const day = slot && slotDay(slot)
    if (!slot || !day) return
    // Its moment came, but nobody was there: not because of the time zone.
    const missed = armed.at < now.getTime() - MISSED_MS
    if (armed.day < today && !missed) {
      await reportSkippedDay(job, dailySlot(armed.day, time), armed.at)
    }
    if (armed.day > day) return
    if (day !== today && (!missed || isDueSoon(job, now))) return
    if (!slotClaims.claim(job, now)) return
    // Not awaited: it can take hours.
    executeScheduledJob(job.id, {
      trigger: 'missed',
      dueAt: now,
      slot,
      slotStart: armed.at,
    }).catch((error) => logError(error))
  }

  /** Shortens a wait that got longer because the clock was set back. */
  const capWait = async (alarm: chrome.alarms.Alarm, now: Date) => {
    const { name, scheduledTime, periodInMinutes } = alarm
    let longest: number | undefined
    if (parseWatchAlarm(name)) longest = WATCH_DELAY_MINUTES
    else if (name === REPORT_ALARM) longest = REPORT_DELAY_MINUTES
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

  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === REPORT_ALARM) {
      await sendReports()
      return
    }
    const retry = parseRetryAlarm(alarm.name)
    if (retry) {
      const jobs = await listScheduledJobsOrNull()
      const job = jobs?.find((each) => each.id === retry.jobId)
      // A job deleted or paused since the failure is not retried. An
      // unreachable server is: that attempt counts as failed and the chain
      // continues (or ends with the notification) from the alarm's policy.
      if (jobs !== null && !job?.enabled) return
      try {
        await executeScheduledJob(retry.jobId, {
          attempt: retry.attempt,
          retryOf: retry.retryOf,
          dueAt: retry.dueAt === undefined ? undefined : new Date(retry.dueAt),
          slot: retry.slot,
        })
      } catch (error) {
        if (error instanceof ServerUnreachableError) {
          await handleUnreachableRetry(retry).catch((cause) => logError(cause))
        } else {
          logError(error)
        }
      }
      return
    }
    const watch = parseWatchAlarm(alarm.name)
    if (watch) {
      await lookAgain(watch.jobId, watch.slot).catch((error) => logError(error))
      return
    }
    if (!alarm.name.startsWith(JOB_ALARM_PREFIX)) return
    const jobId = alarm.name.slice(JOB_ALARM_PREFIX.length)
    await followClock()
    if (await isReplaced(jobId, alarm)) return
    const dueAt = new Date()
    // Pausing or deleting a task only clears the alarm of the profile it was
    // done in; another open profile still fires its own.
    const jobs = await listScheduledJobsOrNull()
    if (jobs !== null) {
      const job = jobs.find((each) => each.id === jobId)
      if (!job) await clearJobAlarm(jobId)
      if (!job?.enabled) return
    }
    // A regular firing supersedes any retry still pending from the previous
    // firing; leaving it would run the job twice.
    await clearRetryAlarms(jobId).catch((error) => logError(error))
    try {
      await executeScheduledJob(jobId, { trigger: 'alarm', dueAt })
    } catch (error) {
      if (error instanceof ServerUnreachableError) {
        // The job (and its own retry policy) lives on the unreachable server,
        // so this first attempt counts as failed under the default policy.
        await handleUnreachableRetry({
          jobId,
          attempt: 1,
          maxRetries: DEFAULT_MAX_RETRIES,
          notifyOnFailure: DEFAULT_NOTIFY_ON_FAILURE,
          dueAt: dueAt.getTime(),
        }).catch((cause) => logError(cause))
      } else {
        logError(error)
      }
    }
  })

  onScheduleMessage('runScheduledJob', async ({ data }) => {
    try {
      // A manual run (or "Retry") replaces any pending automatic retry;
      // leaving it would run the job twice.
      await clearRetryAlarms(data.jobId)
      await executeScheduledJob(data.jobId)
      return { success: true }
    } catch (e) {
      return {
        success: false,
        error: e instanceof Error ? e.message : String(e),
      }
    }
  })

  onScheduleMessage('cancelScheduledJobRun', async ({ data: { runId } }) => {
    try {
      // A cancel stops the job, including retries already waiting to fire.
      const jobId = runJobIds.get(runId)
      if (jobId) await clearRetryAlarms(jobId)
      await stopScheduledJobRun(runId, runConversationIds.get(runId))
      runAbortControllers.get(runId)?.abort()
      return { success: true }
    } catch (e) {
      // Not shown as stopped: the agent may still be at work.
      return {
        success: false,
        error: e instanceof Error ? e.message : String(e),
      }
    }
  })

  const recoverAndCatchUp = async () => {
    await serverAnswers()
    await recoverOrphanedRuns()
    await followClock()
    await syncAlarmState()
    await runMissedJobs()
  }

  chrome.runtime.onStartup.addListener(recoverAndCatchUp)
  chrome.runtime.onInstalled.addListener(recoverAndCatchUp)
  // A worker restarted without a browser restart (an extension reload, or
  // Chrome evicting it) also loses its runs, and fires neither event above.
  void recoverOrphanedRuns().catch((error) => logError(error))
  void followClock()
  // Not a chrome alarm: those stop when the clock is set back.
  setInterval(followClock, CLOCK_CHECK_MS)
}
