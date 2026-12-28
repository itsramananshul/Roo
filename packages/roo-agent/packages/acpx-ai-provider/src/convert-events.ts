import type {
  JSONValue,
  LanguageModelV2FinishReason,
  LanguageModelV2StreamPart,
  LanguageModelV2Usage,
} from '@ai-sdk/provider'
import type {
  AcpRuntimeAvailableCommand,
  AcpRuntimeEvent,
  AcpRuntimeTurnResult,
} from 'acpx/runtime'
import {
  type CommandOutput,
  commandOutputText,
  readCommandOutput,
} from './command-output'
import { fromRuntimeError } from './errors'

type TextStream = 'output' | 'thought'
type BlockKind = TextStream | null
type TextDeltaEvent = Extract<AcpRuntimeEvent, { type: 'text_delta' }>

/** JSON-RPC's text for an error that does not say what went wrong. */
const UNEXPLAINED_ERROR = 'Internal error'

interface ToolCallState {
  blockId: string
  /** The latest title the agent gave the call. */
  toolName: string
  /** What the call was last reported with; unset until it has started. */
  called?: { toolName: string; input: string }
  emittedText: string
  /** The latest full input; it may replace what was streamed so far. */
  input: string
  /** The latest result; it may arrive before the terminal update. */
  result?: string
  inputClosed: boolean
  /** The latest content, when it holds a picture. */
  pictureResult?: PictureResult
  /** What the command printed, from agents that report it separately. */
  commandOutput?: CommandOutput
}

export type UsageUpdateEvent = Extract<AcpRuntimeEvent, { type: 'status' }> & {
  tag: 'usage_update'
}

export interface EventTranslatorOptions {
  generateId: () => string
  /**
   * Invoked with the raw `usage_update` event (including the new `cost`
   * and `breakdown` fields) every time the agent emits one. Synchronous
   * — must not throw or block.
   */
  onUsageUpdate?: (event: UsageUpdateEvent) => void
  /**
   * Invoked with the agent's full advertised slash-command list every
   * time `available_commands_update` arrives. Synchronous — must not
   * throw or block.
   */
  onAvailableCommands?: (commands: AcpRuntimeAvailableCommand[]) => void
  /**
   * For Codex. Its adapter reports a failed turn (a usage limit, a refused
   * model) twice: as message text without a message ID, then as the turn's
   * error. Codex's own replies always have an ID, so text without one is held
   * until the turn goes on or ends, and left out when it is the failure.
   */
  holdUntaggedText?: boolean
}

export interface FinishOptions {
  result: AcpRuntimeTurnResult
  /** Optional usage override; defaults to whatever was accumulated from `status` events. */
  usage?: LanguageModelV2Usage
}

const EMPTY_USAGE: LanguageModelV2Usage = {
  inputTokens: undefined,
  outputTokens: undefined,
  totalTokens: undefined,
}

/** The error text of a failed tool call that came without one. */
const NO_ERROR_DETAILS = 'No error details were received.'

const STOP_REASON_MAP: Record<string, LanguageModelV2FinishReason> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_calls: 'tool-calls',
  tool_use: 'tool-calls',
}

/**
 * Translates `AcpRuntimeEvent`s into AI SDK V2 stream parts.
 *
 * Holds state between `translate()` calls so that text/reasoning blocks
 * open exactly once and tool input deltas are diffed against previously
 * emitted text. Caller is expected to:
 *
 *  1. Call `translate(event)` for each runtime event, enqueuing the
 *     returned parts.
 *  2. After the runtime turn ends (via `turn.events` iterator
 *     completion), pass the result through `resolveFailure(result)`, call
 *     `flush()` to close any open block and then `finish(result)` to emit
 *     the terminal `finish` part.
 */
export class EventTranslator {
  private readonly generateId: () => string
  private readonly onUsageUpdate?: (event: UsageUpdateEvent) => void
  private readonly onAvailableCommands?: (
    commands: AcpRuntimeAvailableCommand[],
  ) => void
  private readonly holdUntaggedText: boolean
  private heldText: TextDeltaEvent | undefined
  private currentBlock: BlockKind = null
  private currentBlockId: string | null = null
  private currentMessageId: string | null = null
  private readonly toolCalls = new Map<string, ToolCallState>()
  private readonly finishedToolCalls = new Set<string>()
  private lastUsageEvent: UsageUpdateEvent | undefined
  private lastPlanText: string | undefined

  constructor(opts: EventTranslatorOptions) {
    this.generateId = opts.generateId
    this.onUsageUpdate = opts.onUsageUpdate
    this.onAvailableCommands = opts.onAvailableCommands
    this.holdUntaggedText = opts.holdUntaggedText ?? false
  }

  translate(event: AcpRuntimeEvent): LanguageModelV2StreamPart[] {
    switch (event.type) {
      case 'text_delta': {
        const parts = this.releaseHeldText()
        if (this.isFailureCandidate(event)) this.heldText = event
        else parts.push(...this.handleTextDelta(event))
        return parts
      }
      case 'tool_call':
        // A failed turn may still close its open steps after the failure text.
        if (event.tag === 'tool_call_update') return this.handleToolCall(event)
        return [...this.releaseHeldText(), ...this.handleToolCall(event)]
      case 'status':
        return this.handleStatus(event)
      case 'error':
        return this.handleError(event)
      case 'done':
        return []
    }
  }

  /**
   * Drops held text that is the turn's failure, so it is only reported as the
   * error. An error that does not say what went wrong takes the text over.
   */
  resolveFailure(result: AcpRuntimeTurnResult): AcpRuntimeTurnResult {
    if (result.status !== 'failed' || !this.heldText) return result
    const reason = this.heldText.text.trim()
    const message = result.error.message.trim()
    if (message !== reason && message !== UNEXPLAINED_ERROR) return result
    this.heldText = undefined
    return { ...result, error: { ...result.error, message: reason } }
  }

  flush(): LanguageModelV2StreamPart[] {
    const parts = this.releaseHeldText()
    parts.push(...this.closeCurrentBlock())
    for (const [, state] of this.toolCalls) {
      if (!state.inputClosed) {
        parts.push({ type: 'tool-input-end', id: state.blockId })
        state.inputClosed = true
      }
    }
    return parts
  }

  finish(opts: FinishOptions): LanguageModelV2StreamPart {
    const { result } = opts
    const finishReason = mapFinishReason(result)
    const usage = opts.usage ?? this.accumulatedUsage()

    const part: Extract<LanguageModelV2StreamPart, { type: 'finish' }> = {
      type: 'finish',
      finishReason,
      usage,
    }

    const acpxMeta: Record<string, JSONValue> = {}
    if (this.lastUsageEvent?.size !== undefined) {
      acpxMeta.contextWindow = this.lastUsageEvent.size
    }
    if (this.lastUsageEvent?.cost !== undefined) {
      acpxMeta.cost = this.lastUsageEvent.cost as JSONValue
    }
    if (result.status === 'failed') {
      acpxMeta.errorCode = result.error.code ?? 'unknown'
      acpxMeta.errorMessage = result.error.message
    }
    if (Object.keys(acpxMeta).length > 0) {
      part.providerMetadata = { acpx: acpxMeta }
    }
    return part
  }

  errorPartIfFailed(result: AcpRuntimeTurnResult): LanguageModelV2StreamPart[] {
    if (result.status !== 'failed') return []
    return [{ type: 'error', error: fromRuntimeError(result.error) }]
  }

  private accumulatedUsage(): LanguageModelV2Usage {
    const ev = this.lastUsageEvent
    if (!ev) return EMPTY_USAGE
    const breakdown = ev.breakdown
    // Prefer the per-turn breakdown when the agent provided one; fall
    // back to the top-level `used` for totalTokens when no breakdown was
    // sent (codex today). `size` is the context-window ceiling — it
    // belongs on providerMetadata.acpx.contextWindow, not on
    // cachedInputTokens.
    return {
      inputTokens: breakdown?.inputTokens,
      outputTokens: breakdown?.outputTokens,
      totalTokens: breakdown?.totalTokens ?? ev.used,
      cachedInputTokens: breakdown?.cachedReadTokens,
      reasoningTokens: breakdown?.thoughtTokens,
    }
  }

  private isFailureCandidate(event: TextDeltaEvent): boolean {
    return (
      this.holdUntaggedText &&
      !event.messageId &&
      event.stream !== 'thought' &&
      event.text.trim() !== ''
    )
  }

  private releaseHeldText(): LanguageModelV2StreamPart[] {
    const held = this.heldText
    this.heldText = undefined
    return held ? this.handleTextDelta(held) : []
  }

  private handleTextDelta(event: TextDeltaEvent): LanguageModelV2StreamPart[] {
    const target: TextStream = event.stream === 'thought' ? 'thought' : 'output'
    const parts: LanguageModelV2StreamPart[] = []

    // ACP chunks are token fragments, so only a new message ID or stream
    // starts a separate AI SDK block. Missing IDs continue the current block;
    // the first identified message also separates any preceding untagged text.
    // Keep generated block IDs: one ACP message can contain both text and
    // reasoning, or resume its text after a tool call.
    const messageChanged =
      event.messageId && event.messageId !== this.currentMessageId
    if (this.currentBlock !== target || messageChanged) {
      parts.push(...this.closeCurrentBlock())
      const id = this.generateId()
      parts.push({
        type: target === 'thought' ? 'reasoning-start' : 'text-start',
        id,
      })
      this.currentBlock = target
      this.currentBlockId = id
      this.currentMessageId = event.messageId ?? null
    }

    if (event.text.length > 0 && this.currentBlockId) {
      parts.push({
        type: target === 'thought' ? 'reasoning-delta' : 'text-delta',
        id: this.currentBlockId,
        delta: event.text,
      })
    }

    return parts
  }

  private closeCurrentBlock(): LanguageModelV2StreamPart[] {
    if (!this.currentBlock || !this.currentBlockId) return []
    const part: LanguageModelV2StreamPart = {
      type: this.currentBlock === 'thought' ? 'reasoning-end' : 'text-end',
      id: this.currentBlockId,
    }
    this.currentBlock = null
    this.currentBlockId = null
    this.currentMessageId = null
    return [part]
  }

  private handleToolCall(
    event: Extract<AcpRuntimeEvent, { type: 'tool_call' }>,
  ): LanguageModelV2StreamPart[] {
    const callId = event.toolCallId
    if (!callId) return []

    let state = this.toolCalls.get(callId)
    // An agent can still send an update after a call finished: Claude Code's
    // PostToolUse hook does, without a title or status. It must not open the
    // call again. Only a new `tool_call` may reuse the id.
    if (
      !state &&
      event.tag === 'tool_call_update' &&
      this.finishedToolCalls.has(callId)
    ) {
      return []
    }

    const parts: LanguageModelV2StreamPart[] = []
    parts.push(...this.closeCurrentBlock())

    if (!state) {
      const toolName = event.title?.trim() || 'tool'
      state = {
        blockId: callId,
        toolName,
        emittedText: '',
        input: '',
        inputClosed: false,
      }
      this.toolCalls.set(callId, state)
      // Announced as dynamic and provider-executed like the tool-call that
      // finishes it. Otherwise the AI SDK files the start under a static
      // `tool-<title>` part and the call under a separate `dynamic-tool`
      // part, which is then saved unfinished and shown as interrupted.
      parts.push({
        type: 'tool-input-start',
        id: callId,
        toolName,
        providerExecuted: true,
        dynamic: true,
      } as LanguageModelV2StreamPart)
    } else {
      // Claude Code opens a call as "Terminal" and names the command in an
      // update. The start part cannot be renamed; the final tool-call can.
      state.toolName = agentTitle(event) ?? state.toolName
    }

    if (event.content) state.pictureResult = toPictureResult(event.content)
    state.commandOutput = readCommandOutput(event, state.commandOutput)

    const input = toolInputText(event)
    if (input !== undefined) parts.push(...this.appendToolText(state, input))

    // Kept from any update: updates carry only what changed, so the terminal
    // one often has nothing but a status.
    const result = toolResultText(event)
    if (result !== undefined) state.result = result

    if (isTerminalToolStatus(event.status)) {
      parts.push(
        ...this.finalizeToolCall(callId, state, event.status === 'failed'),
      )
    } else if (state.called || hasStarted(event)) {
      parts.push(...this.callTool(callId, state))
    }
    return parts
  }

  private appendToolText(
    state: ToolCallState,
    text: string,
  ): LanguageModelV2StreamPart[] {
    if (!text) return []
    state.input = text

    // Deltas can only append. When the input is replaced rather than
    // extended, the final tool-call carries the new input instead.
    // The same goes for input that changes after the call was reported.
    if (state.inputClosed || !text.startsWith(state.emittedText)) return []
    const delta = text.slice(state.emittedText.length)
    if (!delta) return []

    state.emittedText = text
    return [{ type: 'tool-input-delta', id: state.blockId, delta }]
  }

  /**
   * Reports the call, which shows its step as running. Reporting it again
   * replaces its name and input, so that happens only when one changed.
   */
  private callTool(
    callId: string,
    state: ToolCallState,
  ): LanguageModelV2StreamPart[] {
    const { called, toolName, input } = state
    if (called?.toolName === toolName && called.input === input) return []
    state.called = { toolName, input }
    const parts: LanguageModelV2StreamPart[] = []
    if (!state.inputClosed) {
      parts.push({ type: 'tool-input-end', id: state.blockId })
      state.inputClosed = true
    }
    parts.push({
      type: 'tool-call',
      toolCallId: callId,
      toolName,
      input: asJsonInput(input),
      providerExecuted: true,
      // The agent ran this tool itself; the AI SDK has no definition for it.
      // Without `dynamic` it reported every call as a failed, unknown tool
      // (a tool-input-error) before the real result arrived, so the phone
      // page counted each step as failed. The v2 type predates the field;
      // the AI SDK's v2 adapter passes it through unchanged.
      dynamic: true,
    } as LanguageModelV2StreamPart)
    return parts
  }

  private finalizeToolCall(
    callId: string,
    state: ToolCallState,
    failed: boolean,
  ): LanguageModelV2StreamPart[] {
    if (state.commandOutput) {
      state.result = commandOutputText(state.commandOutput)
    }
    const parts = this.callTool(callId, state)
    parts.push({
      type: 'tool-result',
      toolCallId: callId,
      toolName: state.toolName,
      // Never the input: it would be saved, and given to the next agent, as
      // what the tool returned.
      result: state.result || (failed ? NO_ERROR_DETAILS : ''),
      ...(failed ? { isError: true } : {}),
      // Errors are shown as text, so a failed call keeps the text result.
      ...(!failed && state.pictureResult
        ? { result: state.pictureResult }
        : {}),
    })
    this.toolCalls.delete(callId)
    this.finishedToolCalls.add(callId)
    return parts
  }

  private handleStatus(
    event: Extract<AcpRuntimeEvent, { type: 'status' }>,
  ): LanguageModelV2StreamPart[] {
    if (event.tag === 'usage_update') {
      const usageEvent = event as UsageUpdateEvent
      this.lastUsageEvent = usageEvent
      this.onUsageUpdate?.(usageEvent)
      return []
    }
    if (event.tag === 'available_commands_update') {
      if (event.availableCommands) {
        this.onAvailableCommands?.(event.availableCommands)
      }
      return []
    }
    if (event.tag === 'plan') {
      // Emit plan as a self-contained reasoning block with its own id.
      // Doesn't disturb the currently-open text/reasoning block — AI SDK
      // allows multiple reasoning ids to coexist as long as each is
      // properly start/end-paired. The `[Plan]` prefix lets consumers
      // distinguish plan announcements from the agent's chain-of-thought.
      // The whole task list is shown with ticks, and only when it changes.
      const text = planEventText(event, this.lastPlanText !== undefined)
      if (!text || text === this.lastPlanText) return []
      this.lastPlanText = text
      const id = this.generateId()
      return [
        { type: 'reasoning-start', id },
        { type: 'reasoning-delta', id, delta: text },
        { type: 'reasoning-end', id },
      ]
    }
    return []
  }

  private handleError(
    event: Extract<AcpRuntimeEvent, { type: 'error' }>,
  ): LanguageModelV2StreamPart[] {
    const error = fromRuntimeError({
      message: event.message,
      code: event.code,
      retryable: event.retryable,
    })
    return [{ type: 'error', error }]
  }
}

const PLAN_STATUS_MARK: Record<string, string> = {
  completed: '✓',
  in_progress: '→',
  pending: '○',
}

/**
 * The plan announcement as text, preferring the full task list with ticks. It
 * is a Markdown list: thinking is drawn as Markdown, which joins plain lines.
 */
function planEventText(
  event: Extract<AcpRuntimeEvent, { type: 'status' }>,
  hadPlan: boolean,
): string | undefined {
  if (event.entries) {
    if (event.entries.length === 0) {
      return hadPlan ? '[Plan] No tasks.' : undefined
    }
    const lines = event.entries.map(
      (entry) =>
        `- ${PLAN_STATUS_MARK[entry.status] ?? '○'} ${entry.content.trim().replace(/\s*\n\s*/g, ' ')}`,
    )
    return `[Plan]\n\n${lines.join('\n')}`
  }
  const trimmed = event.text.trim()
  return trimmed.length > 0 ? `[Plan] ${trimmed}` : undefined
}

type ToolCallEvent = Extract<AcpRuntimeEvent, { type: 'tool_call' }>
type ToolCallContents = NonNullable<ToolCallEvent['content']>

/** What acpx puts in `title` when the agent sent none. */
const NO_TITLE = 'tool call'

/** The title the agent itself sent with this event, if any. */
function agentTitle(event: ToolCallEvent): string | undefined {
  const title = event.title?.trim()
  return title && title !== NO_TITLE ? title : undefined
}

/**
 * acpx sets a tool event's `text` to a display line, "<title> (<status>)"
 * followed by ": <detail>" when there is one. Returns just the detail.
 */
function toolEventDetail(event: ToolCallEvent): string {
  const text = event.text ?? ''
  const title = event.title?.trim() || NO_TITLE
  const head = event.status ? `${title} (${event.status})` : title
  if (text === head) return ''
  if (text.startsWith(`${head}: `)) return text.slice(head.length + 2)
  return text
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

function stringifyValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** Raw output that is only text blocks (as MCP tools report) reads as text. */
function rawOutputText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) {
    const texts: string[] = []
    for (const block of value) {
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        texts.push((block as { text: string }).text)
      } else {
        return JSON.stringify(value)
      }
    }
    return texts.join('\n')
  }
  return JSON.stringify(value)
}

/**
 * The tool's input: the agent's rawInput when it has one, otherwise the
 * event's detail. An update's detail summarises the output, not the input,
 * so it is never used as input.
 */
function toolInputText(event: ToolCallEvent): string | undefined {
  if (!isEmptyValue(event.rawInput)) return stringifyValue(event.rawInput)
  if (event.tag === 'tool_call_update') return undefined
  const detail = toolEventDetail(event)
  return detail === '' ? undefined : detail
}

/**
 * The result an event reports, '' when it reports an empty one, and undefined
 * when it reports none.
 */
function toolResultText(event: ToolCallEvent): string | undefined {
  const terminal = isTerminalToolStatus(event.status)
  const hasInput = !isEmptyValue(event.rawInput)
  // Until the call ends, content sent with the call or with its input shows
  // what the tool is about to do: a prompt, a plan, a proposed diff.
  const describesInput =
    !terminal && (hasInput || event.tag !== 'tool_call_update')
  const contentResult =
    event.content && !describesInput
      ? toolContentText(event.content)
      : undefined
  const contentHasResult =
    event.content?.some((entry) => {
      if (entry.type !== 'content') return false
      const block = entry.content
      if (block.type === 'text') return block.text.trim() !== ''
      if (block.type !== 'resource') return false
      const text =
        'text' in block.resource ? block.resource.text : block.resource.uri
      return text.trim() !== ''
    }) ?? false
  // Some agents (OpenCode 2) put the real output in content and only
  // metadata in rawOutput; prefer content only when it carries result text,
  // so placeholders like a diff path or link title do not hide rawOutput.
  if (contentResult && contentHasResult) return contentResult
  if (!isEmptyValue(event.rawOutput)) return rawOutputText(event.rawOutput)
  if (contentResult !== undefined) return contentResult
  if (event.rawOutput !== undefined && event.rawOutput !== null) return ''

  // Without output, acpx's detail summarises the input when there is one.
  if (!terminal || hasInput) return undefined
  const detail = toolEventDetail(event)
  return detail === '' ? undefined : detail
}

/**
 * The text of a tool's content. Read here because acpx's detail holds at most
 * 500 characters of it.
 */
function toolContentText(content: ToolCallContents): string {
  return content
    .map((entry) => {
      if (entry.type === 'diff') return `diff ${entry.path}`
      if (entry.type !== 'content') return ''
      const block = entry.content
      if (block.type === 'text') return block.text
      if (block.type === 'resource_link') return block.title || block.name
      if (block.type !== 'resource') return ''
      return 'text' in block.resource ? block.resource.text : block.resource.uri
    })
    .filter((text) => text.trim() !== '')
    .join('\n')
}

function isTerminalToolStatus(status: string | undefined): boolean {
  return status === 'completed' || status === 'failed'
}

/**
 * Whether an unfinished call is running. Not every agent says so: Claude Code
 * keeps a call `pending` until its result, but sends the input before it
 * starts. A pending call without input is still being written.
 */
function hasStarted(event: ToolCallEvent): boolean {
  return event.status === 'in_progress' || !isEmptyValue(event.rawInput)
}

type ToolContent = NonNullable<ToolCallEvent['content']>

/** The shape of an MCP tool result. */
interface PictureResult {
  content: unknown[]
}

/**
 * The content of a tool call as MCP blocks, when it holds a picture. The chat
 * reads pictures from this shape: the run timeline shows them, and older ones
 * are dropped from memory. rawOutput has them in the agent's own format.
 */
function toPictureResult(content: ToolContent): PictureResult | undefined {
  const blocks = content.map((item) =>
    item.type === 'content' ? item.content : item,
  )
  return blocks.some((block) => block.type === 'image')
    ? { content: blocks }
    : undefined
}

function mapFinishReason(
  result: AcpRuntimeTurnResult,
): LanguageModelV2FinishReason {
  if (result.status === 'cancelled') return 'other'
  if (result.status === 'failed') return 'error'
  if (!result.stopReason) return 'stop'
  return STOP_REASON_MAP[result.stopReason] ?? 'unknown'
}

/**
 * The AI SDK parses a provider-executed tool call's input as JSON. ACP agents
 * usually send JSON, but a plain-text input would make the call look broken,
 * so it is wrapped instead.
 */
export function asJsonInput(text: string): string {
  if (text.trim() === '') return text
  try {
    JSON.parse(text)
    return text
  } catch {
    return JSON.stringify({ input: text })
  }
}
