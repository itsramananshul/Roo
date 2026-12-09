import { STOPPED_TOOL_ERROR_TEXT } from '@browseros/shared/constants/tool-results'
import type { UIMessage } from 'ai'
import type { ExecutionStepRecord } from '@/lib/execution-history/types'
import { messagePlainText } from './conversation-branch'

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

function statusOf(state: string, errorText?: string): TimelineStatus {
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
      return 'running'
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
 */
export function buildRunTimeline(
  messages: readonly UIMessage[],
  storedMessages: readonly UIMessage[] = [],
  steps: readonly ExecutionStepRecord[] = [],
): TimelineTurn[] {
  const storedImages = new Map<string, TimelineImage[]>()
  for (const message of storedMessages) {
    for (const part of message.parts) {
      if (!isToolPart(part)) continue
      const tool = part as unknown as ToolLikePart
      const images = extractToolImages(tool.output)
      if (images.length > 0) storedImages.set(tool.toolCallId, images)
    }
  }
  const stepById = new Map(steps.map((step) => [step.id, step]))

  const turns: TimelineTurn[] = []
  let current: TimelineTurn | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      current = {
        userMessage: message,
        promptText: messagePlainText(message),
        entries: [],
      }
      turns.push(current)
      continue
    }
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (!isToolPart(part)) continue
      const tool = part as unknown as ToolLikePart
      const toolName = toolNameOf(tool)
      if (HIDDEN_TOOLS.has(toolName)) continue
      if (!current) {
        current = { promptText: '', entries: [] }
        turns.push(current)
      }
      const step = stepById.get(tool.toolCallId)
      const liveImages = extractToolImages(tool.output)
      current.entries.push({
        toolCallId: tool.toolCallId,
        toolName,
        argsSummary: summarizeToolArgs(tool.input),
        status: statusOf(tool.state, tool.errorText),
        errorText: tool.errorText ?? step?.errorText,
        startedAt: step?.startedAt,
        durationMs: durationOf(step),
        images:
          liveImages.length > 0
            ? liveImages
            : (storedImages.get(tool.toolCallId) ?? []),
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
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1_000)
  return `${minutes}m ${seconds}s`
}
