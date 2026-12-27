/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'
import { isToolUIPart, type UIMessage } from 'ai'

type Part = UIMessage['parts'][number]

/** Whether an entry has what everything that reads its kind relies on. */
export function isReadablePart(part: Part): boolean {
  const entry = (part ?? {}) as unknown as Record<string, unknown>
  const has = (...names: string[]) =>
    names.every((name) => typeof entry[name] === 'string')
  if (!has('type')) return false
  if (part.type === 'text' || part.type === 'reasoning') return has('text')
  if (part.type === 'file') return has('mediaType', 'url')
  return !isToolUIPart(part) || has('toolCallId')
}

/**
 * The parts of a message that can be read. A saved chat can hold messages of
 * an older version, without `parts` or with entries in another shape. They stay
 * in the chat as they are; reading them must never fail.
 */
export function partsOf(message: UIMessage): UIMessage['parts'] {
  return Array.isArray(message.parts)
    ? message.parts.filter(isReadablePart)
    : []
}

/** Copies for the model, which rejects a prompt with parts it cannot read. */
export function withReadableParts(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    const parts = partsOf(message)
    return parts.length === message.parts?.length
      ? message
      : { ...message, parts }
  })
}

/**
 * Checks whether a UIMessage has meaningful content that can be sent
 * to the AI provider without causing validation errors.
 *
 * Two layers of validation can reject messages:
 *
 * 1. **AI SDK** (`validate-ui-messages.ts`):
 *    - `parts` array must be `.nonempty()` — rejects `parts: []`
 *
 * 2. **Provider API** (e.g. Gemini `generateContent`, Anthropic, OpenAI):
 *    - Assistant messages with only empty-string text are rejected
 *      as semantically empty, even though the SDK schema allows it
 *
 * This function guards against both layers so callers can filter
 * messages before passing them to `createAgentUIStream`.
 */
export function hasMessageContent(message: UIMessage): boolean {
  const parts = partsOf(message)

  // A step-start only marks where a step began; on its own it says nothing.
  const hasNonTextPart = parts.some(
    (p) => p.type !== 'text' && p.type !== 'step-start',
  )
  if (hasNonTextPart) return true

  // Only text and step markers — at least one text part must have
  // non-whitespace content.
  return parts.some((p) => p.type === 'text' && p.text.trim().length > 0)
}

/**
 * Whether a reply says and does nothing. A turn that failed before its first
 * output still ends with a message, holding at most the marker of the step
 * that never got going. One that cannot be read did say something.
 */
export function isBlankReply(message: UIMessage): boolean {
  return (
    message.role === 'assistant' &&
    Array.isArray(message.parts) &&
    message.parts.every(
      (part) =>
        isReadablePart(part) &&
        (part.type === 'step-start' ||
          (part.type === 'text' && part.text.trim() === '')),
    )
  )
}

/** Metadata on a message whose words are all from Roo itself, not the agent. */
export interface RooNoticeMetadata {
  rooNotice: true
}

/**
 * A message without what Roo itself said in it. A warning about a download
 * must not make a request count as answered that no agent has answered.
 */
export function withoutRooNotice(message: UIMessage): UIMessage {
  const metadata = message.metadata as Partial<RooNoticeMetadata> | undefined
  if (metadata?.rooNotice !== true) return message
  return {
    ...message,
    parts: partsOf(message).filter((part) => part.type !== 'text'),
  }
}

/**
 * Filters a UIMessage array, removing messages that would fail
 * SDK validation or provider-level content checks.
 */
export function filterValidMessages(messages: UIMessage[]): UIMessage[] {
  return messages.filter(hasMessageContent)
}

/**
 * Remove `reasoning` parts from a message list before it is sent to the model.
 *
 * Reasoning is ephemeral. It stays in the durable and client-displayed history,
 * but must not be replayed to the provider: convertToModelMessages can turn a
 * multi-step assistant message into a reasoning-only assistant message (no text,
 * no tool call), which serializes to `content: null` with no `tool_calls`. Strict
 * OpenAI-compatible providers reject that with "The content field is a required
 * field", so a conversation cannot continue past the first turn once a reasoning
 * model has answered. Stripping reasoning from the request copy keeps replay
 * provider-agnostic; the model still generates fresh reasoning for the new turn.
 */
export function stripReasoningParts(messages: UIMessage[]): UIMessage[] {
  return messages
    .map((message) => {
      const readable = partsOf(message)
      const parts = withoutReasoning(readable)
      return parts.length === readable.length ? message : { ...message, parts }
    })
    .filter(hasMessageContent)
}

/** Where message parts keep what a provider said about them. */
const PROVIDER_DATA_FIELDS = [
  'providerMetadata',
  'callProviderMetadata',
  'resultProviderMetadata',
  'providerOptions',
]

/**
 * The parts without `reasoning`. What follows reasoning in the same step also
 * loses the id OpenAI and Azure gave it: with the id it is sent as a reference
 * to the stored item, which they refuse when its reasoning is not in the
 * prompt. Without the id it is sent in full.
 */
export function withoutReasoning<T extends { type: string }>(parts: T[]): T[] {
  let reasoningRemoved = false
  const kept: T[] = []
  for (const part of parts) {
    if (part.type === 'reasoning') {
      reasoningRemoved = true
      continue
    }
    if (part.type === 'step-start') reasoningRemoved = false
    kept.push(reasoningRemoved ? withoutStoredItemId(part) : part)
  }
  return kept
}

function withoutStoredItemId<T extends object>(part: T): T {
  const result = { ...part } as Record<string, unknown>
  for (const field of PROVIDER_DATA_FIELDS) {
    const data = result[field] as
      | Record<string, Record<string, unknown> | undefined>
      | undefined
    for (const provider of ['openai', 'azure']) {
      const entry = data?.[provider]
      if (entry?.itemId === undefined) continue
      const { itemId: _stored, ...rest } = entry
      result[field] = { ...(result[field] as object), [provider]: rest }
    }
  }
  return result as T
}

/** Names a picture that will not be sent to the model. */
export const PICTURE_LEFT_OUT =
  'A picture from this step is no longer available.'

/**
 * Replaces pictures in an MCP-style tool output with a note. Without the
 * tool's own formatter the SDK sends the output as JSON text, so an inline
 * base64 picture would become hundreds of thousands of characters.
 */
export function withoutPictures<T extends { type: string }>(part: T): T {
  const step = part as T & Record<string, unknown>
  const { content } = (step.output ?? {}) as { content?: unknown }
  if (!Array.isArray(content)) return part
  let changed = false
  const replaced = content.map((item: { type?: unknown } | null) => {
    if (item?.type !== 'image') return item
    changed = true
    return { type: 'text', text: PICTURE_LEFT_OUT }
  })
  if (!changed) return part
  return {
    ...part,
    output: { ...(step.output as object), content: replaced },
  } as T
}

/**
 * Remove tool parts that reference tools not present in the given toolset.
 *
 * When a session is rebuilt with a different set of tools (e.g., workspace
 * removed mid-conversation or MCP server disconnected), the carried-over
 * message history may contain tool parts for tools that no longer exist.
 * The AI SDK validates messages against the current toolset and rejects
 * parts with no matching schema.
 *
 * Tool parts use the type format `tool-${toolName}` (static tools) or
 * `dynamic-tool` (dynamic tools). This function filters out static tool
 * parts whose tool name is not in the provided set, and replaces pictures in
 * the output of a removed dynamic tool with a short note.
 */
export function sanitizeMessagesForToolset(
  messages: UIMessage[],
  toolNames: Set<string>,
): UIMessage[] {
  return messages
    .map((msg) => {
      const parts = partsOf(msg)
      let changed = false
      const filteredParts: UIMessage['parts'] = []
      for (const part of parts) {
        // Static tool parts have type `tool-${toolName}`
        if (part.type.startsWith('tool-')) {
          const toolName = part.type.slice(5)
          if (!toolNames.has(toolName)) {
            changed = true
            continue
          }
        }
        if (part.type === 'dynamic-tool' && !toolNames.has(part.toolName)) {
          const pictureless = withoutPictures(part)
          if (pictureless !== part) {
            changed = true
            filteredParts.push(pictureless)
            continue
          }
        }
        filteredParts.push(part)
      }

      if (!changed) return msg
      return { ...msg, parts: filteredParts }
    })
    .filter(hasMessageContent)
}

/** The result recorded for a tool call that a Stop cut short. */
export { STOPPED_TOOL_ERROR_TEXT }

/**
 * The result recorded for a tool call whose run ended without one for any
 * other reason (a failed turn, or a history saved before this repair existed).
 */
export const INTERRUPTED_TOOL_ERROR_TEXT =
  'Interrupted before this tool finished. No result was recorded.'

/**
 * Drops assistant text parts that say nothing (empty or only whitespace).
 *
 * A Stop or a "steer now" that lands between a text part's start and its
 * first delta leaves `text: ''` in the history; a model can also answer or
 * pause with only line breaks. Replayed, either becomes an empty or blank
 * text block, which strict providers reject, so the next turn would fail.
 * Returns the same array when nothing needed dropping.
 */
export function dropEmptyTextParts(messages: UIMessage[]): UIMessage[] {
  let changed = false
  const result = messages.map((message) => {
    if (message.role !== 'assistant' || !Array.isArray(message.parts)) {
      return message
    }
    const parts = message.parts.filter(
      (part) =>
        !isReadablePart(part) ||
        part.type !== 'text' ||
        part.text.trim().length > 0,
    )
    if (parts.length === message.parts.length) return message
    changed = true
    return { ...message, parts }
  })
  return changed ? result : messages
}

/** Tool states that still wait for a result. */
const UNFINISHED_TOOL_STATES = new Set(['input-streaming', 'input-available'])

/**
 * Gives every tool call that never got a result an `output-error` result, and
 * replaces a non-object input on an `output-error` call with `{}`.
 *
 * A run that is stopped or fails while a tool is still running ends with that
 * tool part in `input-available` (or `input-streaming` if its input was still
 * arriving). Replayed to the model, such a part becomes an assistant tool call
 * with no tool result, and the AI SDK rejects the whole prompt with
 * MissingToolResultsError, so every later turn of the conversation fails. The
 * panel would also show the tool as running forever.
 *
 * A model call with unparsable arguments is saved as an `output-error` part
 * whose input (or deprecated rawInput) is the raw string. Strict
 * OpenAI-compatible servers reject any replayed tool call whose arguments are
 * not a JSON object, so such inputs become `{}`.
 *
 * Recording an error result keeps the transcript valid for every provider and
 * tells the model plainly that the call did not complete. Applies to static
 * (`tool-<name>`) and `dynamic-tool` parts alike. Returns the same array when
 * nothing needed repair.
 */
export function closeUnfinishedToolParts(
  messages: UIMessage[],
  errorText: string = INTERRUPTED_TOOL_ERROR_TEXT,
): UIMessage[] {
  let changed = false
  const result = messages.map((message) => {
    if (!Array.isArray(message.parts)) return message
    let messageChanged = false
    const parts = message.parts.map((part) => {
      const repaired = repairToolPart(part, errorText)
      if (repaired !== part) messageChanged = true
      return repaired
    })
    if (!messageChanged) return message
    changed = true
    return { ...message, parts }
  })
  return changed ? result : messages
}

function repairToolPart(part: Part, errorText: string): Part {
  if (!isReadablePart(part) || !isToolUIPart(part)) return part
  if (
    !UNFINISHED_TOOL_STATES.has(part.state) &&
    part.state !== 'output-error'
  ) {
    return part
  }
  const rawPresent = 'rawInput' in part && part.rawInput !== undefined
  const raw = rawPresent ? part.rawInput : undefined
  const inputValid = isObjectInput(part.input)
  const rawValid = !rawPresent || isObjectInput(raw)
  if (part.state === 'output-error' && inputValid && rawValid) return part
  const fallback = inputValid ? part.input : isObjectInput(raw) ? raw : {}
  const repaired = { ...part } as Record<string, unknown>
  if (!inputValid) repaired.input = fallback
  if (rawPresent && !rawValid) repaired.rawInput = fallback
  if (part.state !== 'output-error') {
    repaired.state = 'output-error'
    repaired.errorText = errorText
  }
  return repaired as Part
}

function isObjectInput(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
