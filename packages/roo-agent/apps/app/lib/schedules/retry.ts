/**
 * Automatic retries for scheduled runs.
 *
 * A failed run (other than a user cancel) is retried up to the job's
 * `maxRetries` times, each attempt waiting longer than the last. The wait is a
 * one-shot chrome.alarm, so a retry survives the background worker being
 * suspended in between. Retry alarms use their own prefix: the schedule's own
 * alarm is `scheduled-job-<id>`, and its listener treats everything after that
 * prefix as a job id, so a retry name must not start with it.
 */

export const DEFAULT_MAX_RETRIES = 2
export const DEFAULT_NOTIFY_ON_FAILURE = true

/** Goes off while the server has not heard yet how some run ended. */
export const REPORT_ALARM = 'scheduled-report'
export const REPORT_DELAY_MINUTES = 1

const RETRY_ALARM_PREFIX = 'scheduled-retry:'

/** Minutes to wait before attempt n+1 after attempt n failed: 1, 5, 15, 30, 60… */
const BACKOFF_MINUTES = [1, 5, 15, 30, 60] as const
export const LONGEST_RETRY_MINUTES = 60

export function retryDelayMinutes(failedAttempt: number): number {
  const index = Math.max(0, failedAttempt - 1)
  return BACKOFF_MINUTES[Math.min(index, BACKOFF_MINUTES.length - 1)]
}

/**
 * The attempt to schedule next, or null when this failure is final: the user
 * cancelled it, or the job's retries are used up.
 */
export function nextRetryAttempt(options: {
  failedAttempt: number
  maxRetries: number | undefined
  cancelled: boolean
}): number | null {
  if (options.cancelled) return null
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  // Attempt 1 is the original run, so maxRetries extra attempts end at 1 + n.
  return options.failedAttempt < 1 + maxRetries
    ? options.failedAttempt + 1
    : null
}

/**
 * The job's retry settings when the retry was scheduled. They ride in the
 * alarm name so a retry that finds the server unreachable can still honour
 * them: the job itself cannot be read then.
 */
export interface RetryPolicy {
  maxRetries?: number
  notifyOnFailure?: boolean
  /** The run being retried. Only the answer of this one can replace the retry. */
  retryOf?: string
  /**
   * When the scheduled firing being retried was (epoch ms), so its retries
   * count as the same occurrence. Absent for a run the user started.
   */
  dueAt?: number
  /** Which occurrence that was; absent while the job cannot be read. */
  slot?: string
}

export interface RetryAlarm extends RetryPolicy {
  jobId: string
  attempt: number
}

/**
 * `scheduled-retry:<attempt>:<jobId>`, or with a policy
 * `scheduled-retry:<attempt>.<maxRetries>.<0|1>.[<dueAt>].[<retryOf>].[<slot>]:<jobId>`.
 */
export function retryAlarmName(
  jobId: string,
  attempt: number,
  policy?: RetryPolicy,
): string {
  const encoded =
    policy?.maxRetries !== undefined && policy.notifyOnFailure !== undefined
      ? [
          attempt,
          policy.maxRetries,
          policy.notifyOnFailure ? 1 : 0,
          policy.dueAt ?? '',
          policy.retryOf ?? '',
          (policy.dueAt !== undefined && policy.slot) || '',
        ].join('.')
      : `${attempt}`
  return `${RETRY_ALARM_PREFIX}${encoded}:${jobId}`
}

export function parseRetryAlarm(name: string): RetryAlarm | null {
  if (!name.startsWith(RETRY_ALARM_PREFIX)) return null
  const rest = name.slice(RETRY_ALARM_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return null
  const [attemptPart, maxPart, notifyPart, duePart, retryOf, slot] = rest
    .slice(0, separator)
    .split('.')
  const attempt = Number(attemptPart)
  const jobId = rest.slice(separator + 1)
  if (!Number.isInteger(attempt) || attempt < 2 || !jobId) return null
  const maxRetries = Number(maxPart)
  if (
    maxPart !== undefined &&
    Number.isInteger(maxRetries) &&
    maxRetries >= 0 &&
    (notifyPart === '0' || notifyPart === '1')
  ) {
    return {
      jobId,
      attempt,
      maxRetries,
      notifyOnFailure: notifyPart === '1',
      ...(duePart && { dueAt: Number(duePart) }),
      ...(retryOf && { retryOf }),
      ...(slot && { slot }),
    }
  }
  return { jobId, attempt }
}

/**
 * What to do when a retry fires but the server cannot be reached, so no run
 * could even be recorded. It counts as a failed attempt: the next one is
 * scheduled within the job's retries, and the last one raises the failure
 * notification. Without this the chain ended silently on a down server.
 */
export function planUnreachableRetry(
  retry: RetryAlarm,
):
  | { kind: 'retry'; attempt: number; delayInMinutes: number }
  | { kind: 'final'; notify: boolean } {
  const next = nextRetryAttempt({
    failedAttempt: retry.attempt,
    maxRetries: retry.maxRetries,
    cancelled: false,
  })
  if (next !== null) {
    return {
      kind: 'retry',
      attempt: next,
      delayInMinutes: retryDelayMinutes(retry.attempt),
    }
  }
  return {
    kind: 'final',
    notify: retry.notifyOnFailure ?? DEFAULT_NOTIFY_ON_FAILURE,
  }
}

/** Drops any pending retry of a job, e.g. when it is deleted or disabled. */
export async function clearRetryAlarms(jobId: string): Promise<RetryAlarm[]> {
  const alarms = new Map(
    (await chrome.alarms.getAll()).map((alarm) => [alarm.name, alarm]),
  )
  const cleared = [...alarms.values()].flatMap((alarm) => {
    const retry = parseRetryAlarm(alarm.name)
    return retry?.jobId === jobId ? [{ alarm, retry }] : []
  })
  await Promise.all(cleared.map(({ alarm }) => chrome.alarms.clear(alarm.name)))
  return cleared.map(({ retry }) => retry)
}

const WATCH_ALARM_PREFIX = 'scheduled-watch:'

/** How often a profile asks about an occurrence that another one has. */
export const WATCH_DELAY_MINUTES = 1

/** `scheduled-watch:<slot>:<jobId>`; see `scheduledSlot` for the slot. */
export function watchAlarmName(jobId: string, slot: string): string {
  return `${WATCH_ALARM_PREFIX}${slot}:${jobId}`
}

export function parseWatchAlarm(
  name: string,
): { jobId: string; slot: string } | null {
  if (!name.startsWith(WATCH_ALARM_PREFIX)) return null
  const rest = name.slice(WATCH_ALARM_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator <= 0 || separator === rest.length - 1) return null
  return { slot: rest.slice(0, separator), jobId: rest.slice(separator + 1) }
}
