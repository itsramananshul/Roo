import dayjs from 'dayjs'
import { AlertCircle, Ban, CheckCircle2, Hand, Loader2 } from 'lucide-react'
import type { FC } from 'react'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import {
  type CacheStepStatus,
  formatDuration,
  type TimelineCacheStep,
  type TimelineEntry,
  type TimelineStatus,
} from '@/modules/chat/run-timeline'

const STATUS_LABEL: Record<TimelineStatus, string> = {
  running: 'Running',
  done: 'Done',
  error: 'Failed',
  stopped: 'Stopped',
  denied: 'Denied',
  'awaiting-approval': 'Needs approval',
}

const StatusIcon: FC<{ status: TimelineStatus }> = ({ status }) => {
  switch (status) {
    case 'done':
      return <CheckCircle2 className="size-3.5 text-emerald-600" />
    case 'error':
      return <AlertCircle className="size-3.5 text-red-600" />
    case 'denied':
    case 'stopped':
      return <Ban className="size-3.5 text-muted-foreground" />
    case 'awaiting-approval':
      return <Hand className="size-3.5 text-[var(--accent-orange)]" />
    default:
      return <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
  }
}

const CACHE_STATUS_LABEL: Record<CacheStepStatus, string> = {
  hit: 'Cache hit',
  healed: 'Healed',
  model: 'Model',
}

const CACHE_STATUS_CLASS: Record<CacheStepStatus, string> = {
  hit: 'border-green-600/40 text-green-700 dark:text-green-400',
  healed: 'border-[var(--accent-orange)]/50 text-[var(--accent-orange)]',
  model: 'border-border text-muted-foreground',
}

/** Per-step action-cache outcome: replayed from cache, healed, or done by the model. */
const CacheSteps: FC<{ steps: TimelineCacheStep[] }> = ({ steps }) => (
  <ul className="flex flex-col gap-0.5">
    {steps.map((step, index) => (
      <li
        // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional within a call
        key={index}
        className="flex items-center gap-1.5 text-[11px]"
      >
        <Badge
          variant="outline"
          className={cn(
            'shrink-0 px-1 py-0 font-normal text-[10px]',
            CACHE_STATUS_CLASS[step.status],
          )}
        >
          {CACHE_STATUS_LABEL[step.status]}
        </Badge>
        <span
          className="min-w-0 truncate text-muted-foreground"
          title={step.label}
        >
          {step.label}
        </span>
      </li>
    ))}
  </ul>
)

export const TimelineRow: FC<{ entry: TimelineEntry }> = ({ entry }) => (
  <li className="flex flex-col gap-1 rounded-md bg-muted/30 px-2 py-1.5">
    <div className="flex items-center gap-1.5 text-xs">
      <StatusIcon status={entry.status} />
      <span className="sr-only">{STATUS_LABEL[entry.status]}</span>
      <span className="min-w-0 flex-1 truncate font-medium font-mono text-[11px]">
        {entry.toolName}
      </span>
      {entry.durationMs !== undefined && (
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {formatDuration(entry.durationMs)}
        </span>
      )}
      <span
        className="w-14 shrink-0 text-right text-[10px] text-muted-foreground"
        title={
          entry.startedAt
            ? dayjs(entry.startedAt).format('YYYY-MM-DD HH:mm:ss')
            : undefined
        }
      >
        {entry.startedAt ? dayjs(entry.startedAt).format('HH:mm:ss') : '—'}
      </span>
    </div>
    {entry.argsSummary && (
      <p
        className="line-clamp-2 break-all text-[11px] text-muted-foreground"
        title={entry.argsSummary}
      >
        {entry.argsSummary}
      </p>
    )}
    {entry.cacheNote && (
      <p className="text-[11px] text-muted-foreground">{entry.cacheNote}</p>
    )}
    {entry.cacheSteps.length > 0 && <CacheSteps steps={entry.cacheSteps} />}
    {entry.errorText && (
      <p
        className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[11px] text-red-600"
        title={entry.errorText}
      >
        {entry.errorText}
      </p>
    )}
    {entry.images.length > 0 && (
      <div className="flex gap-1.5">
        {entry.images.map((image, index) => (
          <img
            // biome-ignore lint/suspicious/noArrayIndexKey: images are positional within a call
            key={index}
            src={image.src}
            alt={`${entry.toolName} screenshot`}
            loading="lazy"
            className="max-h-40 max-w-full rounded border border-border/60 object-contain"
          />
        ))}
      </div>
    )}
  </li>
)
