import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'
import { unwrapToolRunCall } from '@roo/shared/mcp/agent-tool-call'
import type { UIMessage } from 'ai'
import type { ExecutionStepRecord } from '@/lib/execution-history/types'
import { messagePlainText } from './conversation-branch'
import { partsOf } from './message-parts'
import {
  isAccessModeChangedMessage,
  isRunResumedMessage,
  isTurnContinuedMessage,
  resumedRequestOf,
} from './run-resume'
import { failedOutputText } from './tool-failure'
import { mergeDuplicateToolParts } from './tool-part-merge'

/**
 * The run timeline: every tool call in a conversation, grouped by the user
 * turn that caused it.
 *
 * Tool calls come from message parts, which are the source of truth for what
 * ran. Two other sources fill gaps: the stored server copy keeps screenshots
 * the live panel strips to save memory, and the execution-history tracker
 * keeps start/finish times (message parts carry none). Both are joined by
 * `toolCallId`, which the model assigns and every copy shares.
 */

export type TimelineStatus =
  | 'running'
  | 'done'
  | 'error'
  | 'stopped'
  | 'denied'
  | 'awaiting-approval'

export interface TimelineImage {
  src: string
  mediaType: string
}

/** How a step of a cached playbook or scheduled run was resolved. */
export type CacheStepStatus = 'hit' | 'healed' | 'model'

export interface TimelineCacheStep {
  status: CacheStepStatus
  label: string
}

export interface TimelineEntry {
  toolCallId: string
  toolName: string
  argsSummary: string
  status: TimelineStatus
  errorText?: string
  /** ISO time the call started, when the tracker recorded it. */
  startedAt?: string
  durationMs?: number
  images: TimelineImage[]
  /**
   * Action-cache steps the call reported: each replayed step of
   * playbook_replay, or the step an action was recorded as.
   */
  cacheSteps: TimelineCacheStep[]
  /** Set when the call replayed steps saved from an earlier visit to the site. */
  cacheNote?: string
}

export interface TimelineTurn {
  /** The prompting user message, which Replay re-sends in a new branch. */
  userMessage?: UIMessage
  promptText: string
  entries: TimelineEntry[]
}

type UIPart = UIMessage['parts'][number]

interface ToolLikePart {
  type: string
  toolName?: string
  toolCallId: string
  state: string
  input?: unknown
  output?: unknown
  errorText?: string
}

const HIDDEN_TOOLS = new Set(['suggest_schedule', 'suggest_app_connection'])
const SUMMARY_KEYS = [
  'url',
  'query',
  'text',
  'selector',
  'element',
  'path',
  'filePath',
  'command',
  'title',
  'tabId',
  'pageId',
]
const MAX_SUMMARY_CHARS = 140
/** Screenshots are large; a long run keeps only a few per call. */
const MAX_IMAGES_PER_ENTRY = 2

function isToolPart(part: UIPart): boolean {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-')
}

function toolNameOf(part: ToolLikePart): string {
  return part.type === 'dynamic-tool'
    ? (part.toolName ?? 'tool')
    : part.type.slice('tool-'.length)
}

function statusOf(
  state: string,
  errorText: string | undefined,
  isRunning: boolean,
): TimelineStatus {
  switch (state) {
    case 'output-available':
      return 'done'
    case 'output-error':
      // The server records a Stop as an output-error with this exact text.
      return errorText === STOPPED_TOOL_ERROR_TEXT ? 'stopped' : 'error'
    case 'output-denied':
      return 'denied'
    case 'approval-requested':
      return 'awaiting-approval'
    default:
      return isRunning ? 'running' : 'stopped'
  }
}

function outcomeOf(
  tool: ToolLikePart,
  output: unknown,
  step: ExecutionStepRecord | undefined,
  isRunning: boolean,
): Pick<TimelineEntry, 'status' | 'errorText'> {
  const failure = failedOutputText(tool.state, output)
  if (failure) return { status: 'error', errorText: failure }
  return {
    status: statusOf(tool.state, tool.errorText, isRunning),
    errorText: tool.errorText ?? step?.errorText,
  }
}

function truncate(value: string, max = MAX_SUMMARY_CHARS): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/**
 * A one-line description of a call's arguments: the well-known fields first
 * (url, query, selector, …), then the rest, without dumping large payloads.
 */
export function summarizeToolArgs(input: unknown): string {
  if (input === null || input === undefined) return ''
  if (typeof input !== 'object' || Array.isArray(input)) {
    return truncate(formatValue(input))
  }
  const record = input as Record<string, unknown>
  const keys = [
    ...SUMMARY_KEYS.filter((key) => key in record),
    ...Object.keys(record).filter((key) => !SUMMARY_KEYS.includes(key)),
  ]
  const pieces: string[] = []
  for (const key of keys) {
    const value = formatValue(record[key])
    if (!value) continue
    pieces.push(`${key}: ${truncate(value, 60)}`)
    if (pieces.join(', ').length > MAX_SUMMARY_CHARS) break
  }
  return truncate(pieces.join(', '))
}

/** Images a tool result carries (MCP image blocks or AI SDK media parts). */
export function extractToolImages(output: unknown): TimelineImage[] {
  if (!output || typeof output !== 'object') return []
  const blocks =
    (output as { content?: unknown }).content ??
    (output as { value?: unknown }).value
  if (!Array.isArray(blocks)) return []
  const images: TimelineImage[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const candidate = block as {
      type?: string
      data?: unknown
      mimeType?: unknown
      mediaType?: unknown
    }
    const isImage = candidate.type === 'image' || candidate.type === 'media'
    if (!isImage || typeof candidate.data !== 'string' || !candidate.data) {
      continue
    }
    const mediaType =
      typeof candidate.mimeType === 'string'
        ? candidate.mimeType
        : typeof candidate.mediaType === 'string'
          ? candidate.mediaType
          : 'image/png'
    if (!mediaType.startsWith('image/')) continue
    images.push({
      mediaType,
      src: candidate.data.startsWith('data:')
        ? candidate.data
        : `data:${mediaType};base64,${candidate.data}`,
    })
    if (images.length >= MAX_IMAGES_PER_ENTRY) break
  }
  return images
}

const CACHE_LINE = /^\[cache (hit|healed|model)\]\s*(.*)$/
const MAX_CACHE_STEPS = 200

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function isCacheStatus(value: unknown): value is CacheStepStatus {
  return value === 'hit' || value === 'healed' || value === 'model'
}

/**
 * Cache status lines a tool result carries. The server reports them both in
 * structured content (`replay.steps`, `actionCache`) and as `[cache hit]`
 * lines in the text; the text is the fallback because MCP clients may drop
 * structured content before it reaches the transcript.
 */
export function extractCacheSteps(output: unknown): TimelineCacheStep[] {
  const record = asObject(output)
  if (!record) return []
  const structured = asObject(record.structuredContent)
  const replaySteps = asObject(structured?.replay)?.steps
  if (Array.isArray(replaySteps)) {
    return replaySteps
      .map((step) => asObject(step))
      .filter((step) => step && isCacheStatus(step.status))
      .slice(0, MAX_CACHE_STEPS)
      .map((step) => ({
        status: step?.status as CacheStepStatus,
        label: typeof step?.label === 'string' ? step.label : '',
      }))
  }
  const steps: TimelineCacheStep[] = []
  const blocks = record.content ?? record.value
  if (!Array.isArray(blocks)) return steps
  for (const block of blocks) {
    const text = asObject(block)?.text
    if (typeof text !== 'string') continue
    for (const line of text.split('\n')) {
      const match = CACHE_LINE.exec(line.trim())
      if (!match) continue
      steps.push({
        status: match[1] as CacheStepStatus,
        label: match[2] ?? '',
      })
      if (steps.length >= MAX_CACHE_STEPS) return steps
    }
  }
  return steps
}

export const SITE_RECIPE_NOTE = 'Reused steps from a previous visit'

/**
 * A note for a call that replayed a site recipe (steps an earlier chat
 * finished on the same site). Structured content says so in
 * `replay.source`; the text's first line is the fallback.
 */
export function extractCacheNote(output: unknown): string | undefined {
  const record = asObject(output)
  if (!record) return undefined
  const replay = asObject(asObject(record.structuredContent)?.replay)
  if (replay?.source === 'site_recipe') return SITE_RECIPE_NOTE
  const blocks = record.content ?? record.value
  if (!Array.isArray(blocks)) return undefined
  const text = asObject(blocks[0])?.text
  return typeof text === 'string' && text.startsWith(SITE_RECIPE_NOTE)
    ? SITE_RECIPE_NOTE
    : undefined
}

/**
 * What a call to an MCP tool was given and returned. Codex titles such a call
 * "server: tool", wraps the arguments as `{server, tool, arguments}`, and its
 * result is saved as the JSON text of `{result, error}`. Those come back
 * unwrapped; any other call is returned as it is.
 */
function readToolCall(tool: ToolLikePart): { input: unknown; output: unknown } {
  const { input, output } = tool
  const call = asObject(input)
  if (!call || tool.toolName !== `${call.server}: ${call.tool}`) {
    return { input, output }
  }
  return { input: call.arguments, output: codexResult(output) }
}

function codexResult(output: unknown): unknown {
  if (typeof output !== 'string') return output
  try {
    return asObject(JSON.parse(output))?.result ?? output
  } catch {
    return output
  }
}

function durationOf(step: ExecutionStepRecord | undefined): number | undefined {
  if (!step?.startedAt || !step.completedAt) return undefined
  const ms = Date.parse(step.completedAt) - Date.parse(step.startedAt)
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined
}

/**
 * Builds the timeline from the live transcript.
 *
 * @param storedMessages the server's copy, used only for images the live copy
 *   has stripped
 * @param steps tracker records, used only for start time and duration
 * @param isRunning whether the chat is still streaming; unfinished calls of a
 *   settled chat are shown as stopped, not running
 */
export function buildRunTimeline(
  messages: readonly UIMessage[],
  storedMessages: readonly UIMessage[] = [],
  steps: readonly ExecutionStepRecord[] = [],
  isRunning = false,
): TimelineTurn[] {
  const storedImages = new Map<string, TimelineImage[]>()
  for (const message of storedMessages) {
    for (const part of partsOf(message)) {
      if (!isToolPart(part)) continue
      const tool = part as unknown as ToolLikePart
      const images = extractToolImages(readToolCall(tool).output)
      if (images.length > 0) storedImages.set(tool.toolCallId, images)
    }
  }
  const stepById = new Map(steps.map((step) => [step.id, step]))

  const turns: TimelineTurn[] = []
  let current: TimelineTurn | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      if (
        isTurnContinuedMessage(message) ||
        isAccessModeChangedMessage(message)
      ) {
        continue
      }
      const resumedRequest = isRunResumedMessage(message)
        ? resumedRequestOf(message)
        : undefined
      if (isRunResumedMessage(message) && resumedRequest === undefined) {
        continue
      }
      current = {
        userMessage: message,
        promptText: resumedRequest ?? messagePlainText(message),
        entries: [],
      }
      turns.push(current)
      continue
    }
    if (message.role !== 'assistant') continue
    for (const part of mergeDuplicateToolParts(partsOf(message))) {
      if (!isToolPart(part)) continue
      const tool = part as unknown as ToolLikePart
      const { input: rawInput, output } = readToolCall(tool)
      const call = unwrapToolRunCall(toolNameOf(tool), rawInput)
      const toolName = call.name
      if (HIDDEN_TOOLS.has(toolName)) continue
      if (!current) {
        current = { promptText: '', entries: [] }
        turns.push(current)
      }
      const step = stepById.get(tool.toolCallId)
      const liveImages = extractToolImages(output)
      current.entries.push({
        toolCallId: tool.toolCallId,
        toolName,
        argsSummary: summarizeToolArgs(call.input),
        ...outcomeOf(tool, output, step, isRunning),
        startedAt: step?.startedAt,
        durationMs: durationOf(step),
        images:
          liveImages.length > 0
            ? liveImages
            : (storedImages.get(tool.toolCallId) ?? []),
        cacheSteps: extractCacheSteps(output),
        cacheNote: extractCacheNote(output),
      })
    }
  }
  // A turn that ran no tools still matters for Replay, but an empty list of
  // them is noise in a tool timeline unless it is the only thing there.
  return turns.filter((turn) => turn.entries.length > 0 || turn.userMessage)
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return ''
  if (ms < 1_000) return `${ms} ms`
  // Rounded first, so 59.97 s and 1m 59.7s carry over to the next minute.
  if (ms < 59_950) return `${(ms / 1_000).toFixed(1)} s`
  const seconds = Math.round(ms / 1_000)
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}
