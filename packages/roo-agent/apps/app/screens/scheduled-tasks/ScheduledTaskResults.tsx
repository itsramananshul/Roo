import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import {
  Calendar,
  CheckCircle2,
  ChevronDown,
  Clock,
  Loader2,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react'
import type { FC } from 'react'
import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { runText } from '@/lib/schedules/runNotices'
import type {
  ScheduledJob,
  ScheduledJobRun,
} from '@/lib/schedules/scheduleTypes'
import { useScheduledRunQuestions } from '@/modules/ask-user/ask-user.hooks'
import {
  useScheduledJobRuns,
  useScheduledJobs,
} from '@/modules/schedules/schedules.hooks'
import { DiffView } from './DiffView'

dayjs.extend(relativeTime)

interface JobRunWithDetails extends ScheduledJobRun {
  job: ScheduledJob | undefined
}

export interface ScheduledTaskResultsProps {
  onViewRun: (run: ScheduledJobRun) => void
  onCancelRun: (runId: string) => void
  onRetryRun: (jobId: string) => void
}

const getStatusIcon = (status: JobRunWithDetails['status']) => {
  switch (status) {
    case 'completed':
      return <CheckCircle2 className="h-4 w-4 text-green-500" />
    case 'running':
      return <Loader2 className="h-4 w-4 animate-spin text-accent-orange" />
    case 'failed':
      return <XCircle className="h-4 w-4 text-destructive" />
  }
}

const formatTimestamp = (dateString: string) => dayjs(dateString).fromNow()

/**
 * "What changed since the last run": the server diffs each completed run
 * against the job's previous completed one. Absent when there was nothing to
 * compare with (the job's first completed run).
 */
const RunChanges: FC<{ diff: string }> = ({ diff }) => (
  <Collapsible className="px-4 pb-3">
    <CollapsibleTrigger className="group flex items-center gap-1.5 text-muted-foreground text-xs hover:text-foreground">
      <ChevronDown className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" />
      What changed since the last run
      {diff === '' && <span className="opacity-70">(nothing)</span>}
    </CollapsibleTrigger>
    <CollapsibleContent className="pt-2">
      <DiffView diff={diff} />
    </CollapsibleContent>
  </Collapsible>
)

/** What a running task waits for; opening the run shows the card to answer. */
const RunQuestion: FC<{ run: ScheduledJobRun }> = ({ run }) => {
  const [request] = useScheduledRunQuestions(run)
  if (!request) return null
  return (
    <p className="line-clamp-2 text-ellipsis text-muted-foreground text-xs">
      Waiting for your answer: {request.question}
    </p>
  )
}

export const ScheduledTaskResults: FC<ScheduledTaskResultsProps> = ({
  onViewRun,
  onCancelRun,
  onRetryRun,
}) => {
  const { jobRuns } = useScheduledJobRuns()
  const { jobs } = useScheduledJobs()

  const sortedRuns: JobRunWithDetails[] = useMemo(() => {
    const enrichWithJob = (run: ScheduledJobRun): JobRunWithDetails => ({
      ...run,
      job: jobs.find((j) => j.id === run.jobId),
    })

    const running = jobRuns
      .filter((r) => r.status === 'running')
      .map(enrichWithJob)

    const completedOrFailed = jobRuns
      .filter((r) => r.status === 'completed' || r.status === 'failed')
      .sort(
        (a, b) =>
          new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
      )
      .map(enrichWithJob)

    return [...running, ...completedOrFailed]
  }, [jobRuns, jobs])

  if (!sortedRuns.length) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
        <Calendar className="h-10 w-10 opacity-50" />
        <p className="text-sm">No task runs yet</p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {sortedRuns.map((run) => (
        <div
          key={run.id}
          className="rounded-xl border border-border/50 bg-card transition-all hover:border-border"
        >
          <Button
            variant="ghost"
            onClick={() => onViewRun(run)}
            className="h-auto w-full justify-start rounded-xl bg-transparent p-4 text-left"
          >
            <div className="flex w-full items-start gap-3">
              {getStatusIcon(run.status)}
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex items-center gap-2">
                  <span className="truncate font-medium text-foreground text-sm">
                    {run.job?.name}
                  </span>
                  <span className="flex items-center gap-1 text-muted-foreground text-xs">
                    <Clock className="h-3 w-3" />
                    {formatTimestamp(run.startedAt)}
                  </span>
                  {(run.attempt ?? 1) > 1 && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground text-xs">
                      Retry {(run.attempt ?? 1) - 1}
                    </span>
                  )}
                </div>
                {run.status === 'running' && <RunQuestion run={run} />}
                {runText(run) && (
                  <p className="line-clamp-2 text-ellipsis text-muted-foreground text-xs">
                    {runText(run)}
                  </p>
                )}
              </div>
              {run.status === 'running' && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={(e) => {
                    e.stopPropagation()
                    onCancelRun(run.id)
                  }}
                  className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  aria-label="Cancel run"
                >
                  <Square className="h-3.5 w-3.5" />
                </Button>
              )}
              {run.status === 'failed' && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRetryRun(run.jobId)
                  }}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  aria-label="Retry run"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </Button>
          {run.status === 'completed' && run.diffFromPrevious !== undefined && (
            <RunChanges diff={run.diffFromPrevious} />
          )}
        </div>
      ))}
    </div>
  )
}
