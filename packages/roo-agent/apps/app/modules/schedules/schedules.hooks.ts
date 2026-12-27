import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { createQuery } from 'react-query-kit'
import {
  type RunScheduledJobResponse,
  sendScheduleMessage,
} from '@/lib/messaging/schedules/scheduleMessages'
import { recheckWhileUnavailable } from '@/lib/query/query-client'
import {
  clearJobAlarm,
  createAlarmFromJob,
} from '@/lib/schedules/createAlarmFromJob'
import { clearRetryAlarms } from '@/lib/schedules/retry'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import { browserProfileId } from '@/lib/schedules/thisWorker'
import {
  deleteScheduledJob,
  listScheduledJobRuns,
  listScheduledJobs,
  putScheduledJob,
} from './schedules.api'
import { watchScheduleRevision } from './schedules.revision'

/** The background answers with its failure; a caller needs it thrown. */
async function orThrow(
  response: Promise<RunScheduledJobResponse>,
): Promise<void> {
  const { success, error } = await response
  if (!success) throw new Error(error)
}

/** For a job whose alarm this profile is about to set. */
const homeHere = async () => ({
  homeProfileId: await browserProfileId(),
  homeSince: new Date().toISOString(),
})

export const useScheduledJobsQuery = createQuery<ScheduledJob[]>({
  queryKey: ['scheduled-jobs'],
  fetcher: listScheduledJobs,
  refetchInterval: recheckWhileUnavailable,
  refetchIntervalInBackground: true,
})

export const useScheduledJobRunsQuery = createQuery<ScheduledJobRun[]>({
  queryKey: ['scheduled-job-runs'],
  fetcher: listScheduledJobRuns,
  refetchInterval: recheckWhileUnavailable,
  refetchIntervalInBackground: true,
})

/**
 * Keeps this view current with writes made in the background.
 *
 * The alarm runner records runs from a different context, which extension
 * storage used to surface through `watch`. The rows live on the server now, so
 * the background bumps a revision instead and every mounted view refetches.
 */
function useScheduleRevision(): void {
  const queryClient = useQueryClient()

  useEffect(
    () =>
      watchScheduleRevision(() => {
        queryClient.invalidateQueries({
          queryKey: useScheduledJobsQuery.getKey(),
        })
        queryClient.invalidateQueries({
          queryKey: useScheduledJobRunsQuery.getKey(),
        })
      }),
    [queryClient],
  )
}

export interface UseScheduledJobsReturn {
  jobs: ScheduledJob[]
  /** The server could not be reached, as opposed to reporting no jobs. */
  isUnavailable: boolean
  addJob: (
    job: Omit<ScheduledJob, 'id' | 'createdAt' | 'updatedAt'>,
  ) => Promise<void>
  removeJob: (id: string) => Promise<void>
  editJob: (
    id: string,
    updates: Omit<ScheduledJob, 'id' | 'createdAt' | 'updatedAt'>,
  ) => Promise<void>
  toggleJob: (id: string, enabled: boolean) => Promise<void>
  /** Settles when the run ends; rejects when it could not be started. */
  runJob: (id: string) => Promise<void>
}

export function useScheduledJobs(): UseScheduledJobsReturn {
  const queryClient = useQueryClient()
  const jobsQuery = useScheduledJobsQuery()
  useScheduleRevision()

  const jobs = jobsQuery.data ?? []
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: useScheduledJobsQuery.getKey() })

  const saveMutation = useMutation({
    mutationFn: async ({
      job,
      previous,
    }: {
      job: ScheduledJob
      previous?: ScheduledJob
    }) => {
      await putScheduledJob(job)
      // The alarm is the thing that actually makes a schedule fire, so it is
      // rebuilt from the saved job rather than the requested one.
      if (job.enabled) {
        const cadenceUnchanged =
          previous?.enabled === true &&
          previous.homeProfileId === job.homeProfileId &&
          previous.homeSince === job.homeSince &&
          previous.scheduleType === job.scheduleType &&
          previous.scheduleTime === job.scheduleTime &&
          previous.scheduleInterval === job.scheduleInterval
        // An edit of only the name or prompt leaves this profile's alarm
        // where it is, but a profile without one still needs it set.
        if (
          cadenceUnchanged &&
          (await chrome.alarms.get(`scheduled-job-${job.id}`))
        ) {
          return
        }
        // Takes the place of the alarm it had.
        await createAlarmFromJob(job)
        return
      }
      await clearJobAlarm(job.id)
      // A pending retry of a job the user just paused would run anyway.
      await clearRetryAlarms(job.id)
    },
    onSuccess: invalidate,
  })

  const removeMutation = useMutation({
    mutationFn: async (id: string) => {
      // Runs are removed with the job by the cascade on the row. The alarms go
      // last: a task that could not be deleted has to keep running.
      await deleteScheduledJob(id)
      await clearJobAlarm(id)
      await clearRetryAlarms(id)
    },
    onSuccess: () => {
      invalidate()
      queryClient.invalidateQueries({
        queryKey: useScheduledJobRunsQuery.getKey(),
      })
    },
  })

  const save = async (job: ScheduledJob, previous?: ScheduledJob) => {
    await saveMutation.mutateAsync({ job, previous })
  }

  return {
    jobs,
    isUnavailable: jobsQuery.isError,
    addJob: async (job) => {
      const now = new Date().toISOString()
      await save({
        ...job,
        ...(await homeHere()),
        id: crypto.randomUUID(),
        createdAt: now,
        updatedAt: now,
      })
    },
    removeJob: async (id) => {
      await removeMutation.mutateAsync(id)
    },
    editJob: async (id, updates) => {
      const existing = jobs.find((job) => job.id === id)
      if (!existing) return
      const { homeSince: now, ...home } = await homeHere()
      // Changing only details in its own home keeps the wait it was in the
      // middle of; moving it or changing its schedule starts a new wait.
      const keepsSetup =
        existing.homeProfileId === home.homeProfileId &&
        existing.scheduleType === updates.scheduleType &&
        existing.scheduleTime === updates.scheduleTime &&
        existing.scheduleInterval === updates.scheduleInterval
      await save(
        {
          ...updates,
          ...home,
          ...(keepsSetup
            ? existing.homeSince !== undefined && {
                homeSince: existing.homeSince,
              }
            : { homeSince: now }),
          id,
          createdAt: existing.createdAt,
          updatedAt: new Date().toISOString(),
        },
        existing,
      )
    },
    toggleJob: async (id, enabled) => {
      const existing = jobs.find((job) => job.id === id)
      if (!existing) return
      await save(
        {
          ...existing,
          // Only this profile is sure to have an alarm for it now: pausing
          // cleared the one of the profile it was paused in.
          ...(enabled && (await homeHere())),
          enabled,
          updatedAt: new Date().toISOString(),
        },
        existing,
      )
    },
    runJob: (id) =>
      orThrow(sendScheduleMessage('runScheduledJob', { jobId: id })),
  }
}

export interface UseScheduledJobRunsReturn {
  jobRuns: ScheduledJobRun[]
  isUnavailable: boolean
  /** Rejects when the run could not be stopped. */
  cancelJobRun: (runId: string) => Promise<void>
}

export function useScheduledJobRuns(): UseScheduledJobRunsReturn {
  const runsQuery = useScheduledJobRunsQuery()
  useScheduleRevision()

  return {
    jobRuns: runsQuery.data ?? [],
    isUnavailable: runsQuery.isError,
    cancelJobRun: (runId) =>
      orThrow(sendScheduleMessage('cancelScheduledJobRun', { runId })),
  }
}
