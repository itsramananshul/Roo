import { STOPPED_TOOL_ERROR_TEXT } from '@browseros/shared/constants/tool-results'
import {
  BotIcon,
  CheckCircle2,
  CircleDashed,
  CircleStop,
  Clock,
  Loader2,
  ShieldX,
  XCircle,
} from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import {
  Task,
  TaskContent,
  TaskItem,
  TaskTrigger,
} from '@/components/ai-elements/task'
import type {
  ToolInvocationInfo,
  ToolInvocationState,
} from './getMessageSegments'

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
  const shouldBeOpen = isLastMessage && isLastBatch && isStreaming
  // Only the newest batch of a turn that is still streaming can be running.
  const isLive = shouldBeOpen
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
  const triggerTitle = `${completedCount}/${tools.length} actions completed`

  const onManualToggle = (newState: boolean) => {
    setHasUserInteracted(true)
    setIsOpen(newState)
  }

  return (
    <Task open={isOpen} onOpenChange={onManualToggle}>
      <TaskTrigger title={triggerTitle} TriggerIcon={BotIcon} />
      <TaskContent>
        {tools.map((tool) => (
          <div key={tool.toolCallId}>
            <TaskItem className="flex items-center gap-2">
              <ToolStatusIcon
                state={tool.state}
                stopped={isToolStopped(tool, isLive)}
              />
              <span className="flex-1">{formatToolName(tool.toolName)}</span>
            </TaskItem>
          </div>
        ))}
      </TaskContent>
    </Task>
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
const isToolStopped = (tool: ToolInvocationInfo, isLive: boolean) =>
  (tool.state === 'output-error' &&
    tool.errorText === STOPPED_TOOL_ERROR_TEXT) ||
  (!isLive && isToolUnfinished(tool.state))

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
    return <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />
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
