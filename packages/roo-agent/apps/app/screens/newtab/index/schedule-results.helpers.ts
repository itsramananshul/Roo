import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'

export interface JobRunWithDetails extends ScheduledJobRun {
  job: ScheduledJob | undefined
}

export function countRunningRuns(runs: readonly ScheduledJobRun[]): number {
  return runs.filter((run) => run.status === 'running').length
}

/**
 * The jobs the home card shows. Jobs already shown keep their place, so
 * pausing one moves nothing; free places go to the others, active first.
 */
export function nextScheduleCardIds(
  jobs: readonly ScheduledJob[],
  shownIds: readonly string[],
  max: number,
): string[] {
  const kept = shownIds.filter((id) => jobs.some((job) => job.id === id))
  const others = jobs
    .filter((job) => !kept.includes(job.id))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled))
    .map((job) => job.id)
  return [...kept, ...others].slice(0, max)
}

/** Pick the runs the home widget shows: all in-flight runs first, then the most
 * recent finished runs to fill up to `max`. When running runs already meet
 * `max`, every running run is kept (so nothing in-flight is hidden) and no
 * finished runs are added. Each run is paired with its owning job. */
export function selectDisplayedRuns(
  runs: readonly ScheduledJobRun[],
  jobs: readonly ScheduledJob[],
  max: number,
): JobRunWithDetails[] {
  const enrich = (run: ScheduledJobRun): JobRunWithDetails => ({
    ...run,
    job: jobs.find((job) => job.id === run.jobId),
  })

  const running = runs.filter((run) => run.status === 'running').map(enrich)
  if (running.length >= max) return running

  const finished = runs
    .filter((run) => run.status === 'completed' || run.status === 'failed')
    .sort(
      (a, b) =>
        new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    )
    .slice(0, max - running.length)
    .map(enrich)

  return [...running, ...finished]
}

/**
 * The run a result dialog shows, read from the current list on every render
 * so a run that was still going updates when it finishes.
 */
export function findRunWithJob(
  runs: readonly ScheduledJobRun[],
  jobs: readonly ScheduledJob[],
  runId: string | null,
): JobRunWithDetails | null {
  const run = runId ? runs.find((each) => each.id === runId) : undefined
  if (!run) return null
  return { ...run, job: jobs.find((job) => job.id === run.jobId) }
}
