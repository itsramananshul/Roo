import type { ScheduledJobRoutes, ScheduledJobRunRoutes } from '@roo/server'
import { hc } from 'hono/client'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import { browserProfileId, type ThisWorker } from '@/lib/schedules/thisWorker'
import { serverError } from '@/lib/server-error'
import { resolveAgentServerUrl } from '@/modules/browser/agent-server-url.helpers'
import {
  type ScheduledJobRow,
  type ScheduledJobRunRow,
  toScheduledJob,
  toScheduledJobPayload,
  toScheduledJobRun,
  toScheduledJobRunPayload,
} from './schedules.helpers'
import { bumpScheduleRevision } from './schedules.revision'

/** What names a run, and the chat it streams from. */
export interface RunIdentity {
  runId: string
  conversationId: string
  startedAt: number
  attempt: number
}

async function jobsClient() {
  const baseUrl = await resolveAgentServerUrl()
  return hc<ScheduledJobRoutes>(`${baseUrl}/scheduled-jobs`)
}

async function runsClient() {
  const baseUrl = await resolveAgentServerUrl()
  return hc<ScheduledJobRunRoutes>(`${baseUrl}/scheduled-job-runs`)
}

export async function listScheduledJobs(): Promise<ScheduledJob[]> {
  const client = await jobsClient()
  const response = await client.index.$get()
  if (!response.ok) {
    throw new Error(`Failed to load scheduled jobs (${response.status})`)
  }
  const { jobs } = await response.json()
  return (jobs as ScheduledJobRow[]).map(toScheduledJob)
}

export async function putScheduledJob(job: ScheduledJob): Promise<void> {
  const client = await jobsClient()
  const response = await client[':jobId'].$put({
    param: { jobId: job.id },
    json: toScheduledJobPayload(job),
  })
  if (!response.ok) {
    throw await serverError(response)
  }
  await bumpScheduleRevision()
}

/**
 * Asks the server whether this profile may do a run. Several open profiles
 * share the jobs, and only one of them does each scheduled occurrence.
 */
export async function claimScheduledRun(
  jobId: string,
  claim: ThisWorker &
    RunIdentity & {
      retryOf?: string
      slot?: string
      slotStart?: number
      day?: string
      again?: boolean
      noteOnly?: boolean
      patient?: boolean
    },
) {
  const client = await jobsClient()
  const response = await client[':jobId'].claim.$post({
    param: { jobId },
    json: claim,
  })
  if (!response.ok) {
    throw new Error(`Failed to claim scheduled run (${response.status})`)
  }
  return response.json()
}

/**
 * Tells the server which runs this profile gets to one after another, so that
 * no other profile does them in the meantime. Replaces the previous list.
 */
export async function announceScheduledRuns(
  worker: ThisWorker,
  runs: Array<{ jobId: string; slot: string }>,
): Promise<void> {
  const client = await jobsClient()
  const response = await client.upcoming.$post({ json: { worker, runs } })
  if (!response.ok) {
    throw new Error(`Failed to announce scheduled runs (${response.status})`)
  }
}

/** Tells the server how a claimed run ended, so no other profile repeats it. */
export async function reportScheduledRunOutcome(
  jobId: string,
  outcome: {
    slot?: string
    profileId: string
    runId: string
    attempt: number
    retryInMinutes?: number
    failed?: boolean
  },
): Promise<void> {
  const client = await jobsClient()
  const response = await client[':jobId'].outcome.$post({
    param: { jobId },
    json: outcome,
  })
  if (!response.ok) {
    throw new Error(`Failed to report scheduled run (${response.status})`)
  }
}

export async function deleteScheduledJob(jobId: string): Promise<void> {
  const client = await jobsClient()
  const response = await client[':jobId'].$delete({ param: { jobId } })
  if (!response.ok && response.status !== 404) {
    throw new Error(`Failed to delete scheduled job (${response.status})`)
  }
  await bumpScheduleRevision()
}

/** The run history, and the ids of the runs some open profile is doing. */
export interface RunsWithLiveIds {
  runs: ScheduledJobRun[]
  liveRunIds: string[]
  /** Runs the user stopped, maybe from another profile. */
  stoppedRunIds: string[]
}

async function loadRuns(): Promise<RunsWithLiveIds> {
  const client = await runsClient()
  const response = await client.index.$get()
  if (!response.ok) {
    throw new Error(`Failed to load run history (${response.status})`)
  }
  const { runs, liveRunIds, stoppedRunIds } = await response.json()
  return {
    runs: (runs as ScheduledJobRunRow[]).map(toScheduledJobRun),
    // An older server does not say.
    liveRunIds: liveRunIds ?? [],
    stoppedRunIds: stoppedRunIds ?? [],
  }
}

export async function listScheduledJobRuns(): Promise<ScheduledJobRun[]> {
  return (await loadRuns()).runs
}

/** Stops a run of any open profile; done when its agent has stopped. */
export async function stopScheduledJobRun(
  runId: string,
  conversationId: string | undefined,
): Promise<void> {
  const client = await runsClient()
  const response = await client[':runId'].stop.$post({
    param: { runId },
    json: { conversationId },
  })
  if (!response.ok) {
    throw new Error(`Failed to stop run (${response.status})`)
  }
  await bumpScheduleRevision()
}

/** The task of a run was deleted, so there is nothing to save it to. */
export class TaskGoneError extends Error {}

export async function putScheduledJobRun(run: ScheduledJobRun): Promise<void> {
  const client = await runsClient()
  const response = await client[':runId'].$put({
    param: { runId: run.id },
    json: {
      ...toScheduledJobRunPayload(run),
      profileId: await browserProfileId(),
    },
  })
  if (response.status === 404) {
    throw new TaskGoneError('The task of this run was deleted')
  }
  if (!response.ok) {
    throw new Error(`Failed to save run (${response.status})`)
  }
  await bumpScheduleRevision()
}

/**
 * Jobs for callers outside React, returning null when the server could not be
 * reached. The alarm runner uses this to tell "no jobs are due" apart from
 * "the list did not load", which otherwise look identical and would silently
 * skip every scheduled task.
 */
export async function listScheduledJobsOrNull(): Promise<
  ScheduledJob[] | null
> {
  try {
    return await listScheduledJobs()
  } catch {
    return null
  }
}

export async function listScheduledJobRunsOrNull(): Promise<
  ScheduledJobRun[] | null
> {
  try {
    return await listScheduledJobRuns()
  } catch {
    return null
  }
}

export async function listRunsWithLiveIdsOrNull(): Promise<RunsWithLiveIds | null> {
  try {
    return await loadRuns()
  } catch {
    return null
  }
}
