import dayjs from 'dayjs'
import duration from 'dayjs/plugin/duration'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  RotateCcw,
  Square,
  XCircle,
} from 'lucide-react'
import { type FC, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { runText, untoldNotices } from '@/lib/schedules/runNotices'
import type { ScheduledJobRun } from '@/lib/schedules/scheduleTypes'
import { cn } from '@/lib/utils'
import { useScheduledRunQuestions } from '@/modules/ask-user/ask-user.hooks'
import { AskUserCard } from '@/screens/sidepanel/index/AskUserCard'
import {
  LOCAL_FILE_MARKDOWN_COMPONENTS,
  MessagePreviews,
} from '@/screens/sidepanel/index/MessagePreviews'
import { MessageResponse } from './message'

dayjs.extend(duration)

interface RunResultDialogProps {
  run: ScheduledJobRun | null
  jobName?: string
  onOpenChange: (open: boolean) => void
  onCancelRun?: (runId: string) => void
  onRetryRun?: (jobId: string) => void
}

const formatDateTime = (dateStr: string) =>
  dayjs(dateStr).format('MMM D, YYYY, h:mm A')

function formatDuration(startedAt: string, completedAt?: string): string {
  if (!completedAt) return 'Still running'
  const diff = dayjs(completedAt).diff(dayjs(startedAt))
  const d = dayjs.duration(diff)
  const mins = Math.floor(d.asMinutes())
  const secs = d.seconds()
  if (mins === 0) return `${secs} seconds`
  return `${mins}m ${secs}s`
}

const NO_RESULT = (
  <div className="rounded-lg border border-border bg-muted/50 p-4 text-muted-foreground text-sm">
    No result available
  </div>
)

/**
 * A run that is still going: what it asks the user, if it waits for that. Also
 * below a text, which Roo may have written about a download.
 */
const RunningRun: FC<{ run: ScheduledJobRun; hasText: boolean }> = ({
  run,
  hasText,
}) => {
  const questions = useScheduledRunQuestions(run)
  if (questions.length === 0) return hasText ? null : NO_RESULT
  return (
    <div className={cn('flex flex-col gap-3', hasText && 'mt-3')}>
      <p className="text-muted-foreground text-sm">
        This task is waiting for your answer.
      </p>
      {questions.map((request) => (
        <AskUserCard key={request.id} request={request} />
      ))}
    </div>
  )
}

export const RunResultDialog: FC<RunResultDialogProps> = ({
  run,
  jobName,
  onOpenChange,
  onCancelRun,
  onRetryRun,
}) => {
  const [copied, setCopied] = useState(false)

  if (!run) return null

  const isFailure = run.status === 'failed' && !!run.result
  const text = runText(run)
  /** Below the error of a failed run, which is no Markdown. */
  const markdown = isFailure ? untoldNotices(run).join('\n\n') : text

  const handleCopy = async () => {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Dialog open={!!run} onOpenChange={onOpenChange}>
      <DialogContent className="sm:w-[70vw] sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {run.status === 'completed' ? (
              <CheckCircle2 className="h-5 w-5 text-green-500" />
            ) : run.status === 'failed' ? (
              <XCircle className="h-5 w-5 text-destructive" />
            ) : (
              <Loader2 className="h-5 w-5 animate-spin text-accent-orange" />
            )}
            {jobName || 'Run Result'}
          </DialogTitle>
          <div className="text-muted-foreground text-sm">
            {formatDateTime(run.startedAt)} •{' '}
            {formatDuration(run.startedAt, run.completedAt)}
          </div>
        </DialogHeader>

        <ScrollArea className="max-h-[70vh]">
          {isFailure && (
            <div className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4">
              <div className="flex items-center gap-2 text-muted-foreground">
                <AlertCircle className="h-5 w-5" />
                <span className="font-medium text-sm">Task failed</span>
              </div>
              <p className="text-destructive text-sm">{run.result}</p>
            </div>
          )}
          {markdown && (
            <div
              className={cn(
                "prose prose-sm dark:prose-invert [&_[data-streamdown='code-block']]:!w-full [&_[data-streamdown='table-wrapper']]:!w-full max-w-none break-words rounded-lg border border-border bg-muted/50 p-4 prose-code:before:content-none prose-code:after:content-none [&_[data-streamdown='table-wrapper']]:overflow-x-auto",
                isFailure && 'mt-3',
              )}
            >
              <MessageResponse components={LOCAL_FILE_MARKDOWN_COMPONENTS}>
                {markdown}
              </MessageResponse>
              <MessagePreviews
                message={{
                  id: run.id,
                  role: 'assistant',
                  parts: [{ type: 'text', text: markdown }],
                }}
                text={markdown}
              />
            </div>
          )}
          {run.status === 'running' ? (
            <RunningRun run={run} hasText={!!text} />
          ) : (
            !text && NO_RESULT
          )}
        </ScrollArea>

        <DialogFooter>
          {run.status === 'running' && onCancelRun && (
            <Button variant="destructive" onClick={() => onCancelRun(run.id)}>
              <Square className="h-4 w-4" />
              Cancel
            </Button>
          )}
          {run.status === 'failed' && onRetryRun && (
            <Button
              variant="outline"
              onClick={() => {
                onRetryRun(run.jobId)
                onOpenChange(false)
              }}
            >
              <RotateCcw className="h-4 w-4" />
              Retry
            </Button>
          )}
          {text && (
            <Button
              variant="outline"
              onClick={handleCopy}
              className="mr-2 sm:mr-0"
            >
              {copied ? (
                <>
                  <Check className="h-4 w-4" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-4 w-4" />
                  Copy
                </>
              )}
            </Button>
          )}
          <Button onClick={() => onOpenChange(false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
