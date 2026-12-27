import { useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Hand,
  ListTree,
  Loader2,
  RotateCcw,
} from 'lucide-react'
import { type FC, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { CHAT_PLATFORM_QUERY_KEYS } from '@/modules/chat/chat-platform-queries'
import { useChatSessionContext } from '@/modules/chat/chat-session-context'
import { fetchStoredMessages } from '@/modules/chat/conversation-branch'
import { readConversationExecutionSteps } from '@/modules/chat/execution-history-tracker.hooks'
import {
  buildRunTimeline,
  type CacheStepStatus,
  formatDuration,
  type TimelineCacheStep,
  type TimelineEntry,
  type TimelineStatus,
  type TimelineTurn,
} from '@/modules/chat/run-timeline'

/** How often an open drawer refreshes local step timings while a run streams. */
const LIVE_REFRESH_MS = 2_000

/**
 * Header button plus a drawer listing every tool call in the conversation,
 * grouped by the request that caused it. "Replay" re-sends that request as a
 * new turn in a fresh branch, leaving this conversation as it is.
 */
export const ChatTimelineButton: FC<{
  /**
   * Controlled mode: the header's overflow menu owns the open state, so the
   * drawer renders without its own trigger button.
   */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}> = ({ open: controlledOpen, onOpenChange }) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const controlled = controlledOpen !== undefined
  const open = controlled ? controlledOpen : uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  return (
    <>
      {!controlled && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          title="Run timeline"
        >
          <ListTree className="h-4 w-4" />
          <span className="sr-only">Run timeline</span>
        </button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
          <SheetHeader className="border-b">
            <SheetTitle>Run timeline</SheetTitle>
            <SheetDescription>
              Every tool call in this conversation, newest turn last.
            </SheetDescription>
          </SheetHeader>
          {open && <TimelineBody onReplayed={() => setOpen(false)} />}
        </SheetContent>
      </Sheet>
    </>
  )
}

const TimelineBody: FC<{ onReplayed: () => void }> = ({ onReplayed }) => {
  const { conversationId, messages, status, replayTurn } =
    useChatSessionContext()
  const isRunning = status === 'streaming' || status === 'submitted'
  const queryClient = useQueryClient()
  // The stored copy restores screenshots the live panel strips to save memory.
  // It can be large and the server only saves it when a turn completes, so it
  // is fetched once per opening and again when a run ends, never polled
  // while streaming.
  const { data: stored } = useQuery({
    queryKey: CHAT_PLATFORM_QUERY_KEYS.storedMessages(conversationId),
    queryFn: () => fetchStoredMessages(conversationId),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: 'always',
  })
  const wasRunning = useRef(isRunning)
  useEffect(() => {
    if (wasRunning.current && !isRunning) {
      void queryClient.invalidateQueries({
        queryKey: CHAT_PLATFORM_QUERY_KEYS.storedMessages(conversationId),
      })
    }
    wasRunning.current = isRunning
  }, [isRunning, conversationId, queryClient])
  const { data: steps } = useQuery({
    queryKey: CHAT_PLATFORM_QUERY_KEYS.executionSteps(conversationId),
    queryFn: () => readConversationExecutionSteps(conversationId),
    refetchInterval: isRunning ? LIVE_REFRESH_MS : false,
  })
  const turns = buildRunTimeline(messages, stored ?? [], steps ?? [], isRunning)
  const toolCount = turns.reduce((sum, turn) => sum + turn.entries.length, 0)

  if (toolCount === 0) {
    return (
      <p className="p-4 text-muted-foreground text-sm">
        No tool calls in this conversation yet.
      </p>
    )
  }

  return (
    <div className="styled-scrollbar flex-1 overflow-y-auto p-3">
      <ol className="flex flex-col gap-4">
        {turns.map((turn, index) => (
          <TurnSection
            key={turn.userMessage?.id ?? `turn-${index}`}
            turn={turn}
            canReplay={Boolean(turn.userMessage && turn.promptText)}
            onReplay={async () => {
              if (turn.userMessage && (await replayTurn(turn.userMessage))) {
                onReplayed()
              }
            }}
          />
        ))}
      </ol>
    </div>
  )
}

const TurnSection: FC<{
  turn: TimelineTurn
  canReplay: boolean
  onReplay: () => Promise<void>
}> = ({ turn, canReplay, onReplay }) => {
  const [replaying, setReplaying] = useState(false)
  if (turn.entries.length === 0) return null
  return (
    <li className="flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <p
          className="line-clamp-2 min-w-0 flex-1 font-medium text-xs"
          title={turn.promptText}
        >
          {turn.promptText || 'Earlier request'}
        </p>
        {canReplay && (
          <Button
            size="sm"
            variant="outline"
            className="h-6 shrink-0 gap-1 px-2 text-[11px]"
            disabled={replaying}
            title="Run this request again in a new branch"
            onClick={async () => {
              setReplaying(true)
              try {
                await onReplay()
              } finally {
                setReplaying(false)
              }
            }}
          >
            {replaying ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <RotateCcw className="size-3" />
            )}
            Replay
          </Button>
        )}
      </div>
      <ol className="flex flex-col gap-1.5 border-border/60 border-l pl-3">
        {turn.entries.map((entry) => (
          <TimelineRow key={entry.toolCallId} entry={entry} />
        ))}
      </ol>
    </li>
  )
}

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

const TimelineRow: FC<{ entry: TimelineEntry }> = ({ entry }) => (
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
      <p className={cn('line-clamp-3 text-[11px] text-red-600')}>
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
