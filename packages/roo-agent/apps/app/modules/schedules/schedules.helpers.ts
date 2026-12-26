import type {
  ScheduledJob,
  ScheduledJobRun,
  ToolCallExecution,
} from '@/lib/schedules/scheduleTypes'

/** A job row as the server returns it: absent values are null, times are epoch. */
export interface ScheduledJobRow {
  id: string
  name: string
  query: string
  scheduleType: ScheduledJob['scheduleType']
  scheduleTime: string | null
  scheduleInterval: number | null
  enabled: boolean
  providerId: string | null
  lastRunAt: number | null
  // Optional so a row from a server that predates them still converts.
  deletedProviderName?: string | null
  maxRetries?: number
  notifyOnFailure?: boolean
  homeProfileId?: string | null
  homeSince?: number | null
  daysRun?: Array<{ day: string; at: number }> | null
  createdAt: number
  updatedAt: number
}

/** A run row as the server returns it. */
export interface ScheduledJobRunRow {
  id: string
  jobId: string
  // Optional so a row from a server that predates them still converts.
  conversationId?: string | null
  notices?: string[] | null
  status: ScheduledJobRun['status']
  startedAt: number
  completedAt: number | null
  result: string | null
  finalResult: string | null
  executionLog: string | null
  toolCalls: ToolCallExecution[] | null
  error: string | null
  attempt?: number
  diffFromPrevious?: string | null
}

function orUndefined<T>(value: T | null): T | undefined {
  return value ?? undefined
}

function toIso(value: number | null): string | undefined {
  return value === null ? undefined : new Date(value).toISOString()
}

function toEpoch(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

export function toScheduledJob(row: ScheduledJobRow): ScheduledJob {
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    scheduleType: row.scheduleType,
    scheduleTime: orUndefined(row.scheduleTime),
    scheduleInterval: orUndefined(row.scheduleInterval),
    enabled: row.enabled,
    providerId: orUndefined(row.providerId),
    // An older Roo that gave the task another one left the name standing.
    deletedProviderName: row.providerId
      ? undefined
      : orUndefined(row.deletedProviderName ?? null),
    lastRunAt: toIso(row.lastRunAt),
    maxRetries: row.maxRetries,
    notifyOnFailure: row.notifyOnFailure,
    homeProfileId: orUndefined(row.homeProfileId ?? null),
    homeSince: toIso(row.homeSince ?? null),
    daysRun: orUndefined(row.daysRun ?? null),
    // Not nullable in the database, so these always convert.
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
}

/** The request body for a job write. `id` travels in the path instead. */
export function toScheduledJobPayload(job: ScheduledJob) {
  return {
    name: job.name,
    query: job.query,
    scheduleType: job.scheduleType,
    scheduleTime: job.scheduleTime,
    scheduleInterval: job.scheduleInterval,
    enabled: job.enabled,
    providerId: job.providerId,
    lastRunAt: toEpoch(job.lastRunAt),
    maxRetries: job.maxRetries,
    notifyOnFailure: job.notifyOnFailure,
    homeProfileId: job.homeProfileId,
    homeSince: toEpoch(job.homeSince),
    createdAt: toEpoch(job.createdAt),
  }
}

/**
 * The job to write back when recording that a run finished.
 *
 * Takes the current list rather than a job captured earlier: a run can last
 * minutes, and the user can rename, reschedule, disable or repoint the job
 * while it goes. Writing an earlier copy back would revert all of it.
 *
 * Returns null when the job was deleted during the run, so finishing does not
 * resurrect it.
 */
export function applyLastRunAt(
  jobs: readonly ScheduledJob[],
  jobId: string,
  at: string,
): ScheduledJob | null {
  const job = jobs.find((each) => each.id === jobId)
  return job ? { ...job, lastRunAt: at } : null
}

export function toScheduledJobRun(row: ScheduledJobRunRow): ScheduledJobRun {
  return {
    id: row.id,
    jobId: row.jobId,
    conversationId: orUndefined(row.conversationId ?? null),
    notices: orUndefined(row.notices ?? null),
    status: row.status,
    startedAt: new Date(row.startedAt).toISOString(),
    completedAt: toIso(row.completedAt),
    result: orUndefined(row.result),
    finalResult: orUndefined(row.finalResult),
    executionLog: orUndefined(row.executionLog),
    toolCalls: orUndefined(row.toolCalls),
    error: orUndefined(row.error),
    attempt: row.attempt,
    // '' survives: it means "no change", unlike null ("nothing to compare").
    diffFromPrevious: orUndefined(row.diffFromPrevious ?? null),
  }
}

export function toScheduledJobRunPayload(run: ScheduledJobRun) {
  return {
    jobId: run.jobId,
    conversationId: run.conversationId,
    status: run.status,
    // Required by the server, and a run always carries the time it began.
    startedAt: toEpoch(run.startedAt) ?? Date.now(),
    completedAt: toEpoch(run.completedAt),
    result: run.result,
    finalResult: run.finalResult,
    executionLog: run.executionLog,
    toolCalls: run.toolCalls,
    error: run.error,
    // diffFromPrevious and notices are the server's and never sent.
    attempt: run.attempt,
  }
}
