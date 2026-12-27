import { unwrapToolRunCall } from '@roo/shared/mcp/agent-tool-call'
import type { DynamicToolUIPart, ToolUIPart, UIMessage } from 'ai'
import { partsOf } from '@/modules/chat/message-parts'
import { failedOutputText } from '@/modules/chat/tool-failure'
import type {
  ExecutionStepApproval,
  ExecutionStepRecord,
  ExecutionStepState,
} from './types'

const NUDGE_TOOL_NAMES = new Set(['suggest_schedule', 'suggest_app_connection'])
const TERMINAL_STEP_STATES = new Set<ExecutionStepState>([
  'output-available',
  'output-error',
  'output-denied',
])
const MAX_PREVIEW_CHARS = 180

type ToolLikePart = ToolUIPart | DynamicToolUIPart

function truncateText(value: string): string {
  if (value.length <= MAX_PREVIEW_CHARS) return value
  return `${value.slice(0, MAX_PREVIEW_CHARS - 3)}...`
}

function getToolName(part: ToolLikePart): string {
  const name =
    part.type === 'dynamic-tool'
      ? part.toolName
      : part.type.replace('tool-', '')
  return unwrapToolRunCall(name, part.input).name
}

function isToolPart(part: UIMessage['parts'][number]): part is ToolLikePart {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-')
}

function isExecutionToolPart(
  part: UIMessage['parts'][number],
): part is ToolLikePart {
  if (!isToolPart(part)) return false
  return !NUDGE_TOOL_NAMES.has(getToolName(part))
}

function getPreviewText(part: ToolLikePart): string {
  if (part.state === 'approval-requested') {
    return 'Waiting for approval'
  }

  if (part.state === 'approval-responded') {
    return part.approval?.approved === false
      ? 'Approval rejected'
      : 'Approval granted'
  }

  if (part.state === 'output-denied') {
    return 'Action denied'
  }

  if (part.state === 'output-error') {
    return 'Action failed'
  }

  if (part.state === 'output-available') {
    return 'Completed successfully'
  }

  if (part.state === 'input-available') {
    return 'Action running'
  }

  return 'Preparing action'
}

function getApproval(part: ToolLikePart): ExecutionStepApproval | undefined {
  return part.approval
    ? {
        id: part.approval.id,
        approved: part.approval.approved,
        reason: part.approval.reason,
      }
    : undefined
}

function getCompletedAt(
  existingStep: ExecutionStepRecord | undefined,
  state: ExecutionStepState,
  nowIso: string,
): string | undefined {
  if (existingStep?.completedAt) return existingStep.completedAt
  if (!TERMINAL_STEP_STATES.has(state)) return undefined
  return nowIso
}

function createStepRecord(
  part: ToolLikePart,
  order: number,
  nowIso: string,
  existingStep?: ExecutionStepRecord,
): ExecutionStepRecord {
  const failure = failedOutputText(part.state, part.output)
  const state: ExecutionStepState = failure ? 'output-error' : part.state
  // Deliberately omit `input`/`output`: nothing renders them, and tool
  // results carry inline base64 screenshots that otherwise pile up in the
  // history store and get re-serialized on every write (#1972). previewText
  // and the counts are enough for the step summary.
  return {
    id: part.toolCallId,
    toolName: getToolName(part),
    order,
    state,
    startedAt: existingStep?.startedAt ?? nowIso,
    completedAt: getCompletedAt(existingStep, state, nowIso),
    errorText: failure ? truncateText(failure) : part.errorText,
    previewText: failure ? 'Action failed' : getPreviewText(part),
    approval: getApproval(part),
  }
}

export function getMessageText(
  message?: Pick<UIMessage, 'parts'> | null,
): string {
  if (!message) return ''

  return partsOf(message)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n\n')
    .trim()
}

export function getResponsePreview(message?: Pick<UIMessage, 'parts'> | null) {
  return truncateText(getMessageText(message))
}

export function normalizeExecutionSteps(args: {
  assistantMessage?: UIMessage | null
  previousSteps?: ExecutionStepRecord[]
  nowIso: string
}) {
  const { assistantMessage, previousSteps = [], nowIso } = args
  const previousStepsById = new Map(
    previousSteps.map((step) => [step.id, step]),
  )

  const steps = assistantMessage
    ? partsOf(assistantMessage).flatMap((part, index) => {
        if (!isExecutionToolPart(part)) return []
        const existingStep = previousStepsById.get(part.toolCallId)
        return [createStepRecord(part, index, nowIso, existingStep)]
      })
    : []

  return {
    assistantMessageId: assistantMessage?.id,
    steps,
    actionCount: steps.length,
    approvalCount: steps.filter((step) => step.approval).length,
    deniedCount: steps.filter((step) => step.state === 'output-denied').length,
    errorCount: steps.filter((step) => step.state === 'output-error').length,
  }
}
