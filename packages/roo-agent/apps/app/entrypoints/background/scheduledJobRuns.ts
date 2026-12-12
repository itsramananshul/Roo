import { logError } from '@/lib/log-error'
import { onScheduleMessage } from '@/lib/messaging/schedules/scheduleMessages'
import {
  createAlarmFromJob,
  isDailyAlarmMisaligned,
} from '@/lib/schedules/createAlarmFromJob'
import { getChatServerResponse } from '@/lib/schedules/getChatServerResponse'
import {
  clearRetryAlarms,
  DEFAULT_MAX_RETRIES,
  DEFAULT_NOTIFY_ON_FAILURE,
  nextRetryAttempt,
  parseRetryAlarm,
  planUnreachableRetry,
  type RetryAlarm,
  retryAlarmName,
  retryDelayMinutes,
} from '@/lib/schedules/retry'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import { createSlotClaims } from '@/lib/schedules/slots'
import {
  listScheduledJobRunsOrNull,
  listScheduledJobsOrNull,
  putScheduledJob,
  putScheduledJobRun,
} from '@/modules/schedules/schedules.api'
import { applyLastRunAt } from '@/modules/schedules/schedules.helpers'
import {
  notifyRunFailed,
  registerScheduleNotificationClicks,
} from './scheduleNotifications'

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000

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

/** One automatic run per job and scheduled occurrence (alarm vs catch-up). */
const slotClaims = createSlotClaims()

/** What started a run: its own alarm, the startup catch-up, or anything else. */
type RunTrigger = 'alarm' | 'missed'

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
 *                  executeScheduledJob(jobId, attempt)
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
  // failed run to show for it. Skipping the pass instead leaves the next
  // startup to retry.
  const recoverOrphanedRuns = async () => {
    const current = await listScheduledJobRunsOrNull()
    if (current === null) return

    const orphaned = current.filter(
      (run) =>
        run.status === 'running' &&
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

      if (
        !existingAlarm ||
        isDailyAlarmMisaligned(job, existingAlarm.scheduledTime)
      ) {
        await createAlarmFromJob(job)
      }
    }
  }

  // Takes the run rather than its id: the caller already holds it, and merging
  // locally avoids re-reading a list to update one row.
  const updateJobRun = async (
    run: ScheduledJobRun,
    updates: Partial<Omit<ScheduledJobRun, 'id' | 'jobId' | 'startedAt'>>,
  ) => {
    await putScheduledJobRun({ ...run, ...updates })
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

  /**
   * After a failed attempt: schedule the next one, or, when this was the last
   * (or the user cancelled), raise the failure notification if the job wants
   * it. Re-reads the job so an edit made during the run (fewer retries, alerts
   * off) is honoured.
   */
  const handleFailure = async (
    job: ScheduledJob,
    run: ScheduledJobRun,
    errorMessage: string,
    cancelled: boolean,
  ) => {
    const latest =
      (await listScheduledJobsOrNull())?.find((each) => each.id === job.id) ??
      job
    const attempt = run.attempt ?? 1
    const next = nextRetryAttempt({
      failedAttempt: attempt,
      maxRetries: latest.maxRetries,
      cancelled,
    })
    if (next !== null) {
      // The policy rides along so a retry that finds the server down can
      // still count itself against the right limit.
      await chrome.alarms.create(
        retryAlarmName(job.id, next, {
          maxRetries: latest.maxRetries,
          notifyOnFailure: latest.notifyOnFailure ?? DEFAULT_NOTIFY_ON_FAILURE,
        }),
        { delayInMinutes: retryDelayMinutes(attempt) },
      )
      return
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

  const executeScheduledJob = async (
    jobId: string,
    attempt = 1,
    trigger?: RunTrigger,
  ): Promise<void> => {
    const jobs = await listScheduledJobsOrNull()
    if (jobs === null) throw new ServerUnreachableError()

    const job = jobs.find((each) => each.id === jobId)
    if (!job) {
      throw new Error(`Job not found: ${jobId}`)
    }

    // Claimed before any await, so the alarm and the catch-up cannot both
    // start this occurrence.
    const claimed = trigger ? slotClaims.claim(job) : true
    if (trigger === 'alarm' && job.enabled && job.scheduleType === 'daily') {
      // Re-arm from the local clock, not a fixed 24-hour period, so a
      // daylight-saving change does not move the run by an hour.
      await createAlarmFromJob(job).catch((error) => logError(error))
    }
    if (!claimed) return

    const jobRun: ScheduledJobRun = {
      id: crypto.randomUUID(),
      jobId,
      startedAt: new Date().toISOString(),
      status: 'running',
      attempt,
    }
    const abortController = new AbortController()
    runsStartedHere.add(jobRun.id)
    runAbortControllers.set(jobRun.id, abortController)
    runJobIds.set(jobRun.id, jobId)

    let failure: { message: string; cancelled: boolean } | null = null
    try {
      // Trimming to the per-job cap happens on the server, so creating a run
      // does not have to rewrite the job's whole history to stay bounded.
      await putScheduledJobRun(jobRun)
      const response = await getChatServerResponse({
        message: job.query,
        signal: abortController.signal,
        providerId: job.providerId,
      })

      await updateJobRun(jobRun, {
        status: 'completed',
        completedAt: new Date().toISOString(),
        result: response.text,
        finalResult: response.finalResult,
        executionLog: response.executionLog,
        toolCalls: response.toolCalls,
      })
    } catch (e) {
      const cancelled = abortController.signal.aborted
      const message = cancelled
        ? 'Cancelled by user'
        : e instanceof Error
          ? e.message
          : String(e)
      failure = { message, cancelled }
      await updateJobRun(jobRun, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        result: message,
        error: message,
      }).catch((error) => logError(error))
    } finally {
      runAbortControllers.delete(jobRun.id)
      runJobIds.delete(jobRun.id)
      await updateJobLastRunAt(jobId).catch((error) => logError(error))
    }

    if (failure) {
      await handleFailure(job, jobRun, failure.message, failure.cancelled)
    }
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
          maxRetries: retry.maxRetries,
          notifyOnFailure: retry.notifyOnFailure,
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

  let runningMissedJobs = false

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: TODO(dani) refactor to reduce complexity
  const runMissedJobs = async () => {
    if (runningMissedJobs) return
    runningMissedJobs = true

    try {
      const loadedJobs = await listScheduledJobsOrNull()
      const runs = await listScheduledJobRunsOrNull()
      if (loadedJobs === null || runs === null) return

      const jobs = loadedJobs.filter((j) => j.enabled)
      const now = Date.now()
      const cutoff = now - TWENTY_FOUR_HOURS_MS

      for (const job of jobs) {
        const hasRecentRun = runs.some(
          (r) => r.jobId === job.id && new Date(r.startedAt).getTime() > cutoff,
        )
        if (hasRecentRun) continue

        const hasRunningRun = runs.some(
          (r) => r.jobId === job.id && r.status === 'running',
        )
        if (hasRunningRun) continue

        if (job.scheduleType === 'daily' && job.scheduleTime) {
          const [hours, minutes] = job.scheduleTime.split(':').map(Number)
          const scheduledToday = new Date()
          scheduledToday.setHours(hours, minutes, 0, 0)
          if (now < scheduledToday.getTime()) continue
        }

        if (
          (job.scheduleType === 'hourly' || job.scheduleType === 'minutes') &&
          job.scheduleInterval
        ) {
          const intervalMs =
            job.scheduleType === 'hourly'
              ? job.scheduleInterval * 60 * 60 * 1000
              : job.scheduleInterval * 60 * 1000
          const createdAt = new Date(job.createdAt).getTime()
          if (now - createdAt < intervalMs) continue
        }

        await executeScheduledJob(job.id, 1, 'missed')
      }
    } finally {
      runningMissedJobs = false
    }
  }

  chrome.alarms.onAlarm.addListener(async (alarm) => {
    const retry = parseRetryAlarm(alarm.name)
    if (retry) {
      const jobs = await listScheduledJobsOrNull()
      const job = jobs?.find((each) => each.id === retry.jobId)
      // A job deleted or paused since the failure is not retried. An
      // unreachable server is: that attempt counts as failed and the chain
      // continues (or ends with the notification) from the alarm's policy.
      if (jobs !== null && !job?.enabled) return
      try {
        await executeScheduledJob(retry.jobId, retry.attempt)
      } catch (error) {
        if (error instanceof ServerUnreachableError) {
          await handleUnreachableRetry(retry).catch((cause) => logError(cause))
        } else {
          logError(error)
        }
      }
      return
    }
    if (!alarm.name.startsWith('scheduled-job-')) return
    const jobId = alarm.name.replace('scheduled-job-', '')
    // A regular firing supersedes any retry still pending from the previous
    // firing; leaving it would run the job twice.
    await clearRetryAlarms(jobId).catch((error) => logError(error))
    try {
      await executeScheduledJob(jobId, 1, 'alarm')
    } catch (error) {
      if (error instanceof ServerUnreachableError) {
        // The job (and its own retry policy) lives on the unreachable server,
        // so this first attempt counts as failed under the default policy.
        await handleUnreachableRetry({
          jobId,
          attempt: 1,
          maxRetries: DEFAULT_MAX_RETRIES,
          notifyOnFailure: DEFAULT_NOTIFY_ON_FAILURE,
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

  onScheduleMessage('cancelScheduledJobRun', async ({ data }) => {
    const controller = runAbortControllers.get(data.runId)
    if (!controller) {
      return { success: false, error: 'Run not found or already completed' }
    }
    // A cancel stops the job, including retries already waiting to fire.
    const jobId = runJobIds.get(data.runId)
    if (jobId) {
      await clearRetryAlarms(jobId).catch((error) => logError(error))
    }
    controller.abort()
    return { success: true }
  })

  const recoverAndCatchUp = async () => {
    await recoverOrphanedRuns()
    await syncAlarmState()
    await runMissedJobs()
  }

  chrome.runtime.onStartup.addListener(recoverAndCatchUp)
  chrome.runtime.onInstalled.addListener(recoverAndCatchUp)
  // A worker restarted without a browser restart (an extension reload, or
  // Chrome evicting it) also loses its runs, and fires neither event above.
  void recoverOrphanedRuns().catch((error) => logError(error))
}
