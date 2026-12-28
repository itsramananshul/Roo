import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'
import {
  Check,
  ChevronDown,
  CircleDashed,
  CircleStop,
  Clock,
  Download,
  Eye,
  FileText,
  Globe,
  Hourglass,
  Keyboard,
  LayoutGrid,
  Loader2,
  MousePointerClick,
  ScrollText,
  Search,
  ShieldX,
  Sparkles,
  SquareTerminal,
  Wrench,
  XCircle,
} from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import type {
  ToolInvocationInfo,
  ToolInvocationState,
} from './getMessageSegments'
import {
  describeTool,
  failureLabel,
  presentTense,
  type ToolIconKind,
  workingHost,
} from './tool-labels'

const TOOL_ICONS: Record<ToolIconKind, typeof Globe> = {
  open: Globe,
  click: MousePointerClick,
  type: Keyboard,
  read: ScrollText,
  look: Eye,
  search: Search,
  tabs: LayoutGrid,
  file: FileText,
  terminal: SquareTerminal,
  wait: Hourglass,
  download: Download,
  other: Wrench,
}

export interface ToolBatchProps {
  tools: ToolInvocationInfo[]
  isLastBatch: boolean
  isLastMessage: boolean
  isStreaming: boolean
}

export const ToolBatch: FC<ToolBatchProps> = ({
  tools,
  isLastBatch,
  isLastMessage,
  isStreaming,
}) => {
  const turnStreaming = isLastMessage && isStreaming
  const shouldBeOpen = turnStreaming && isLastBatch
  // Parallel calls can still be running in an older batch of the same turn.
  const isLive = shouldBeOpen
  const hasRunningTool =
    turnStreaming && tools.some((tool) => isToolUnfinished(tool.state))
  const [isOpen, setIsOpen] = useState(shouldBeOpen)
  const [hasUserInteracted, setHasUserInteracted] = useState(false)

  useEffect(() => {
    if (isLastMessage && !hasUserInteracted) {
      if (isLastBatch) {
        setIsOpen(isStreaming)
      } else {
        setIsOpen(false)
      }
    }
  }, [isStreaming, isLastMessage, isLastBatch, hasUserInteracted])

  const completedCount = tools.filter((t) => isToolCompleted(t.state)).length
  const host = workingHost(tools)
  const summary =
    completedCount === tools.length
      ? `${tools.length} ${tools.length === 1 ? 'step' : 'steps'} done`
      : `${completedCount} of ${tools.length} steps done`

  const onManualToggle = (newState: boolean) => {
    setHasUserInteracted(true)
    setIsOpen(newState)
  }

  // Plain list straight on the page: while running, a "Working" line and
  // every step; afterwards one "N steps done" line that opens the list.
  return (
    <Collapsible open={isOpen} onOpenChange={onManualToggle}>
      {isLive ? (
        <div className="flex items-center gap-1.5 px-1.5 pb-1 text-muted-foreground text-xs">
          <Sparkles className="h-3 w-3" />
          <span>{host ? `Working on ${host}` : 'Working'}</span>
          <CollapsibleTrigger className="ml-auto cursor-pointer rounded-full p-0.5 hover:text-foreground">
            <ChevronDown
              className={cn(
                'h-3.5 w-3.5 transition-transform',
                !isOpen && '-rotate-90',
              )}
            />
            <span className="sr-only">
              {isOpen ? 'Hide steps' : 'Show steps'}
            </span>
          </CollapsibleTrigger>
        </div>
      ) : (
        <CollapsibleTrigger className="flex cursor-pointer items-center gap-1.5 px-1.5 py-0.5 text-muted-foreground text-xs hover:text-foreground">
          {completedCount === tools.length ? (
            <Check className="h-3.5 w-3.5 text-green-500" />
          ) : hasRunningTool ? (
            <Loader2
              className="h-3.5 w-3.5 animate-spin text-[var(--accent-orange)]"
              aria-label="Running"
            />
          ) : (
            <CircleStop className="h-3.5 w-3.5" />
          )}
          <span>{summary}</span>
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 transition-transform',
              !isOpen && '-rotate-90',
            )}
          />
        </CollapsibleTrigger>
      )}
      <CollapsibleContent>
        <ul className="space-y-0.5 pt-0.5">
          {tools.map((tool) => {
            const label = describeTool(tool.toolName, tool.input)
            const Icon = TOOL_ICONS[label.icon]
            const stopped = isToolStopped(tool, turnStreaming)
            const failed = !stopped && isToolError(tool.state)
            const shown = failed ? failureLabel(label) : label
            const running = !stopped && isToolInProgress(tool.state)
            // A coding agent's step stays in `input-streaming` while it runs.
            const unfinished = !stopped && isToolUnfinished(tool.state)
            return (
              <li
                key={tool.toolCallId}
                title={
                  failed && tool.errorText
                    ? tool.errorText
                    : formatToolName(tool.toolName)
                }
                className={cn(
                  'flex items-center gap-2.5 rounded-lg px-1.5 py-1 text-[12.5px]',
                  running && 'bg-[var(--accent-orange)]/[0.08]',
                )}
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-orange)]" />
                <span className="min-w-0 flex-1 truncate">
                  {unfinished ? presentTense(shown.verb) : shown.verb}
                  {shown.detail ? (
                    <span className="text-muted-foreground">
                      {' '}
                      {shown.detail}
                    </span>
                  ) : null}
                </span>
                <ToolStatusIcon state={tool.state} stopped={stopped} />
              </li>
            )
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}

const formatToolName = (name: string) => {
  return name
    ?.replace(/_/g, ' ')
    ?.replace(/([a-z])([A-Z])/g, '$1 $2')
    ?.replace(/^./, (s) => s.toUpperCase())
}

const isToolCompleted = (state: ToolInvocationState) =>
  state === 'result' || state === 'output-available'

const isToolInProgress = (state: ToolInvocationState) =>
  state === 'call' || state === 'input-available'

const isToolError = (state: ToolInvocationState) => state === 'output-error'

const isToolDenied = (state: ToolInvocationState) => state === 'output-denied'

const isToolWaitingForApproval = (state: ToolInvocationState) =>
  state === 'approval-requested'

const isToolUnfinished = (state: ToolInvocationState) =>
  isToolInProgress(state) ||
  state === 'input-streaming' ||
  state === 'partial-call'

/**
 * A call that a Stop cut short: the server records it as an `output-error`
 * with STOPPED_TOOL_ERROR_TEXT. A call still unfinished once its turn is no
 * longer streaming (the live stream ended before that record arrived, or an
 * older history) has stopped as well, and must not spin forever.
 */
const isToolStopped = (tool: ToolInvocationInfo, turnStreaming: boolean) =>
  (tool.state === 'output-error' &&
    tool.errorText === STOPPED_TOOL_ERROR_TEXT) ||
  (!turnStreaming && isToolUnfinished(tool.state))

const ToolStatusIcon: FC<{ state: ToolInvocationState; stopped: boolean }> = ({
  state,
  stopped,
}) => {
  if (stopped) {
    return (
      <CircleStop
        className="h-3.5 w-3.5 text-muted-foreground"
        aria-label="Stopped"
      />
    )
  }
  if (isToolCompleted(state)) {
    return <Check className="h-3.5 w-3.5 text-green-500" aria-label="Done" />
  }
  if (isToolWaitingForApproval(state)) {
    return <Clock className="h-3.5 w-3.5 text-yellow-500" />
  }
  if (isToolDenied(state)) {
    return <ShieldX className="h-3.5 w-3.5 text-red-400" />
  }
  if (isToolInProgress(state)) {
    return (
      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-orange)]" />
    )
  }
  if (isToolError(state)) {
    return <XCircle className="h-3.5 w-3.5 text-destructive" />
  }
  return <CircleDashed className="h-3.5 w-3.5 text-muted-foreground" />
}
