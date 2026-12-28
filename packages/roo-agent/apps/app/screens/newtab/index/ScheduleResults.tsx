import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { Play, Plus, Square } from 'lucide-react'
import { type FC, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { RunResultDialog } from '@/components/ai-elements/run-result-dialog'
import { Switch } from '@/components/ui/switch'
import { logError } from '@/lib/log-error'
import { runErrorText } from '@/lib/schedules/runError'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import { cn } from '@/lib/utils'
import {
  useScheduledJobRuns,
  useScheduledJobs,
} from '@/modules/schedules/schedules.hooks'
import { withStoppingNotice } from '@/modules/schedules/stoppingNotice'
import { formatSchedule } from '@/screens/scheduled-tasks/ScheduledTaskCard'
import {
  findRunWithJob,
  firstScheduleCardIds,
  orderScheduleCardJobs,
} from './schedule-results.helpers'

dayjs.extend(relativeTime)

const MAX_DISPLAY_COUNT = 4

/** The newest run of each job, keyed by job id. */
function latestRunByJob(
  runs: readonly ScheduledJobRun[],
): Map<string, ScheduledJobRun> {
  const latest = new Map<string, ScheduledJobRun>()
  for (const run of runs) {
    const current = latest.get(run.jobId)
    if (!current || dayjs(run.startedAt).isAfter(current.startedAt)) {
      latest.set(run.jobId, run)
    }
  }
  return latest
}

function describeJob(job: ScheduledJob, run: ScheduledJobRun | undefined) {
  if (!job.enabled) return `${formatSchedule(job)} · paused`
  if (run?.status === 'running') return `${formatSchedule(job)} · running now`
  if (run?.status === 'failed') {
    return `${formatSchedule(job)} · failed ${dayjs(run.startedAt).fromNow()}`
  }
  const lastRun = run?.startedAt ?? job.lastRunAt
  return lastRun
    ? `${formatSchedule(job)} · ran ${dayjs(lastRun).fromNow()}`
    : formatSchedule(job)
}

/** Home page card listing the user's schedules, like the Scheduled Tasks page. */
export const ScheduleResults: FC = () => {
  const navigate = useNavigate()
  // An id, not a copy of the run: a copy taken while the run was going kept
  // showing it as running after it finished.
  const [viewingRunId, setViewingRunId] = useState<string | null>(null)

  const { jobRuns, cancelJobRun } = useScheduledJobRuns()
  const {
    jobs,
    runJob,
    toggleJob,
    isUnavailable: jobsUnavailable,
  } = useScheduledJobs()
  const viewingRun = findRunWithJob(jobRuns, jobs, viewingRunId)

  const latestRuns = useMemo(() => latestRunByJob(jobRuns), [jobRuns])
  // Keep the same rows while this page stays open, so pausing one does not
  // move another job under the pointer. Opening the page again re-sorts them.
  const cardOrder = useRef<string[] | null>(null)
  const displayedJobs = useMemo(() => {
    if (cardOrder.current === null && jobs.length > 0) {
      cardOrder.current = firstScheduleCardIds(jobs, MAX_DISPLAY_COUNT)
    }
    return cardOrder.current
      ? orderScheduleCardJobs(jobs, cardOrder.current)
      : []
  }, [jobs])

  const openSchedules = () => navigate('/scheduled')

  const handleCancelRun = async (runId: string) => {
    try {
      await withStoppingNotice(runId, cancelJobRun(runId))
    } catch (error) {
      toast.error('Couldn’t stop the scheduled task.')
      logError(error, { message: 'Failed to stop a scheduled task run' })
    }
  }

  const handleRun = async (jobId: string) => {
    try {
      await runJob(jobId)
    } catch (error) {
      toast.error(runErrorText(error))
      logError(error, { message: 'Failed to run a scheduled task' })
    }
  }

  const handleToggle = async (jobId: string, enabled: boolean) => {
    try {
      await toggleJob(jobId, enabled)
    } catch (error) {
      toast.error('Couldn’t update the scheduled task. Please try again.')
      logError(error, { message: 'Failed to toggle a scheduled task' })
    }
  }

  // runJob resolves only when the new run ends, so the dialog closes first
  // instead of minutes later, under whatever the user is doing by then.
  const handleRetryRun = async (jobId: string) => {
    setViewingRunId(null)
    await handleRun(jobId)
  }

  return (
    <section className="roo-glass min-w-0 flex-1 rounded-[24px] p-[18px]">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-[0.11em]">
          Schedules
        </h2>
        {jobs.length > 0 ? (
          <button
            type="button"
            onClick={openSchedules}
            className="text-[12px] text-muted-foreground hover:text-foreground"
          >
            View all
          </button>
        ) : null}
      </div>

      {jobs.length === 0 ? (
        jobsUnavailable ? null : (
          <p className="mb-2 text-[13.5px] text-foreground/75">
            Have Roo do a task on its own, every morning or every hour.
          </p>
        )
      ) : (
        <ul className="mb-2 space-y-1">
          {displayedJobs.map((job) => {
            const run = latestRuns.get(job.id)
            const running = run?.status === 'running'
            return (
              <li key={job.id} className="group flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    run ? setViewingRunId(run.id) : openSchedules()
                  }
                  title={run ? 'See the last result' : 'Open schedules'}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1 text-left"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-2 shrink-0 rounded-full bg-muted-foreground/40',
                      job.enabled &&
                        run?.status === 'completed' &&
                        'bg-green-500',
                      job.enabled && running && 'animate-pulse bg-[#3466f6]',
                      job.enabled &&
                        run?.status === 'failed' &&
                        'bg-destructive',
                    )}
                  />
                  <span className="min-w-0">
                    <span
                      className={cn(
                        'block truncate text-[13.5px] text-foreground/90',
                        !job.enabled && 'text-foreground/55',
                      )}
                    >
                      {job.name}
                    </span>
                    <span className="block truncate text-[11.5px] text-muted-foreground">
                      {describeJob(job, run)}
                    </span>
                  </span>
                </button>
                {running && run ? (
                  <button
                    type="button"
                    onClick={() => handleCancelRun(run.id)}
                    className="grid size-7 shrink-0 place-items-center rounded-full text-destructive opacity-0 hover:bg-destructive/10 focus-visible:opacity-100 group-hover:opacity-100"
                    aria-label={`Stop ${job.name}`}
                    title="Stop this run"
                  >
                    <Square className="size-3.5" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleRun(job.id)}
                    className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                    aria-label={`Run ${job.name} now`}
                    title="Run now"
                  >
                    <Play className="size-3.5" />
                  </button>
                )}
                <Switch
                  checked={job.enabled}
                  onCheckedChange={(enabled) => handleToggle(job.id, enabled)}
                  aria-label={`${job.enabled ? 'Pause' : 'Resume'} ${job.name}`}
                />
              </li>
            )
          })}
        </ul>
      )}

      <button
        type="button"
        onClick={openSchedules}
        className="inline-flex items-center gap-1 font-semibold text-[13.5px] text-[var(--accent-orange)] hover:underline"
      >
        <Plus className="size-3.5" />
        New schedule
      </button>

      <RunResultDialog
        run={viewingRun}
        jobName={viewingRun?.job?.name}
        onOpenChange={(open) => !open && setViewingRunId(null)}
        onCancelRun={handleCancelRun}
        onRetryRun={handleRetryRun}
      />
    </section>
  )
}
