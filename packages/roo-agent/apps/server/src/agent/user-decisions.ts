/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What the user answered, refused and chose, in a few lines.
 *
 * Answers reach the agent as results of tool calls, and those are the first to
 * go when a chat gets too long. Without this the agent asks again, or does what
 * the user had refused. Each way to shorten a chat puts these lines in place of
 * the calls it leaves out. Texts of a page are never among them: they must not
 * reach the agent as the user's words.
 */

import {
  unwrapRooToolCall,
  unwrapToolRunCall,
} from '@roo/shared/mcp/agent-tool-call'
import {
  type AssistantContent,
  type DynamicToolUIPart,
  getToolName,
  isToolUIPart,
  type ModelMessage,
  type ToolUIPart,
  type UIMessage,
  type UserModelMessage,
} from 'ai'
import { normalizeToolName } from '../lib/playbooks/playbook-recorder'
import { toolResultOutputToText } from './compaction/content'
import { textWeight } from './compaction/text-weight'
import { partsOf } from './message-validation'

const NOTE_START =
  '[Left out above to save space, still valid: what the user answered, refused and wrote before, oldest first. Do not ask for any of it again. Where a later message says otherwise, that one counts.'
const NOTE_END = 'End of what was left out.]'

/** All lines together; a run can ask for hundreds of things. */
const MAX_NOTE_CHARS = 8_000
const MAX_LINE_CHARS = 2_000
const MIN_LINE_CHARS = 200
const MAX_QUESTION_CHARS = 300

export interface UserDecision {
  /** The tool call it was the answer to; none for what the user wrote. */
  callId?: string
  /** The message it was in, by place. */
  at: number
  line: string
}

interface AnsweredCall {
  id: string
  at: number
  name: string
  input: unknown
  /** Undefined while the call has no result. */
  output?: string
}

/** The user's decisions in the calls of a prompt, oldest first. */
export function decisionsInPrompt(messages: ModelMessage[]): UserDecision[] {
  const inputs = new Map<string, unknown>()
  const calls: AnsweredCall[] = []
  for (const [at, message] of messages.entries()) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type === 'tool-call') inputs.set(part.toolCallId, part.input)
      if (part.type !== 'tool-result') continue
      calls.push({
        id: part.toolCallId,
        at,
        name: part.toolName,
        input: inputs.get(part.toolCallId),
        output: toolResultOutputToText(part.output),
      })
    }
  }
  return decisionsOf(calls)
}

/** The user's decisions in the calls of saved messages, oldest first. */
export function decisionsInChat(messages: UIMessage[]): UserDecision[] {
  return decisionsOf(
    messages.flatMap((message, at) =>
      partsOf(message).flatMap((part): AnsweredCall[] =>
        isToolUIPart(part)
          ? [
              {
                id: part.toolCallId,
                at,
                name: getToolName(part),
                input: part.input,
                output: outcomeText(part),
              },
            ]
          : [],
      ),
    ),
  )
}

function outcomeText(part: ToolUIPart | DynamicToolUIPart): string | undefined {
  if (part.state === 'output-available') return savedOutputText(part.output)
  return part.state === 'output-error' ? part.errorText : undefined
}

/** The text of a tool result as it is saved: plain, MCP content, or nested. */
function savedOutputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) return output.map(savedOutputText).join('\n')
  if (!output || typeof output !== 'object') return ''
  const { content, text } = output as { content?: unknown; text?: unknown }
  if (typeof text === 'string') return text
  return content === undefined ? '' : savedOutputText(content)
}

/** Roo's own tools say it so when the user refuses something. */
const REFUSED =
  /^[^\n]{0,500}?\bthe user (said no|did not approve|denied)\b[^\n]*(Do not |Nothing was |did not run)/i
/** What follows an answer after the user worked in a tab: the page itself. */
const PAGE_AFTER_ANSWER = /\n\n(?:Page \d+ now:|Could not snapshot page )/
/** How a call ends when the question is still open, and the id of that. */
const STILL_OPEN = /\bask_user_wait with id "([^"]+)"/

function decisionsOf(calls: AnsweredCall[]): UserDecision[] {
  const open = new Map<string, string>()
  return calls.flatMap(({ id, at, name: rawName, input, output }) => {
    if (!output) return []
    const roo = unwrapRooToolCall(rawName, asRecord(input))
    const call = unwrapToolRunCall(normalizeToolName(roo.name), roo.input)
    const args = asRecord(call.input)
    const text = output.trim()
    const asksUser = call.name === 'ask_user'
    const waits = call.name === 'ask_user_wait'
    const question = asksUser
      ? `You asked: "${oneLine(String(args.question ?? ''), MAX_QUESTION_CHARS)}"`
      : waits
        ? open.get(String(args.id))
        : undefined
    const openId = STILL_OPEN.exec(text)?.[1]
    if (openId !== undefined) {
      const asked = oneLine(text.split(/,? and they have not /)[0], 300)
      if (!waits) open.set(openId, question ?? asked)
      return []
    }
    if (asksUser || waits) {
      if (!/^The user (?!was not asked)/.test(text)) return []
      const answer = text.split(PAGE_AFTER_ANSWER)[0]
      return [
        { callId: id, at, line: [question, answer].filter(Boolean).join(' ') },
      ]
    }
    if (!REFUSED.test(text)) return []
    return [{ callId: id, at, line: text.split('\n')[0] }]
  })
}

/**
 * What a user message of the prompt decided: a reply to a question the agent
 * asked in the chat, or, with `isInTurn`, something added to the task it works
 * on. An older request is none: noted here, it would read like one to work on.
 * `isRooNote` knows the texts that Roo wrote itself, to go on with a task.
 */
export function writtenInPrompt(
  messages: ModelMessage[],
  at: number,
  isInTurn: boolean,
  isRooNote: (text: string) => boolean,
): UserDecision[] {
  const message = messages[at]
  if (message?.role !== 'user') return []
  const before = messages[at - 1]
  const asked = lastPart(
    before?.role === 'assistant' ? wordsOf(before.content) : '',
    MAX_QUESTION_CHARS,
  )
  const isReply = /[?？؟]/.test(asked)
  if (!isReply && !isInTurn) return []
  const question = isReply ? `You asked: "${asked}" ` : ''
  const texts =
    typeof message.content === 'string'
      ? [message.content]
      : message.content.flatMap((part) =>
          part.type === 'text' ? [part.text] : [],
        )
  return texts
    .map((text) => text.trim())
    .filter((text) => text && !isRooNote(text))
    .map((text) => ({ at, line: `${question}The user wrote: "${text}"` }))
}

/** The user's replies to questions of the agent in saved messages. */
export function repliesInChat(
  messages: UIMessage[],
  isRooNote: (message: UIMessage) => boolean,
): UserDecision[] {
  const said = messages.map(
    ({ role, ...message }): ModelMessage => ({
      role: role === 'user' ? 'user' : 'assistant',
      content: partsOf({ role, ...message })
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n'),
    }),
  )
  return said.flatMap((_, at) =>
    writtenInPrompt(said, at, false, () => isRooNote(messages[at])),
  )
}

function wordsOf(content: AssistantContent): string {
  if (typeof content === 'string') return content.trim()
  return content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim()
}

/** The note for the prompt; empty for no decisions. */
export function decisionNote(all: string[], maxChars = MAX_NOTE_CHARS): string {
  // Only the last of equal lines: the same thing can be refused many times.
  const lines = [
    ...new Set(
      all
        .map((line) => oneLine(line, MAX_LINE_CHARS))
        .filter(Boolean)
        .reverse(),
    ),
  ].reverse()
  const limit = Math.min(maxChars, MAX_NOTE_CHARS)
  let shown = lines
  for (
    let most = MAX_LINE_CHARS / 2;
    size(shown) > limit && most >= MIN_LINE_CHARS / 2;
    most /= 2
  ) {
    shown = lines.map((line) => oneLine(line, Math.max(most, MIN_LINE_CHARS)))
  }
  while (shown.length > 0 && size(shown) > limit) shown = shown.slice(1)
  if (shown.length === 0) return ''
  return [NOTE_START, ...shown.map((line) => `- ${line}`), NOTE_END].join('\n')
}

function size(lines: string[]): number {
  return lines.reduce((sum, line) => sum + textWeight(line) + 3, 0)
}

/** The lines of a note that an earlier shortening put into a prompt. */
function linesOfNote(text: string): string[] {
  if (!text.startsWith(NOTE_START)) return []
  return text
    .split('\n')
    .flatMap((line) => (line.startsWith('- ') ? [line.slice(2)] : []))
}

/** Splits a user message into the note put into it and everything else. */
export function takeDecisionNote(message: UserModelMessage): {
  message: UserModelMessage
  lines: string[]
} {
  if (typeof message.content === 'string') return { message, lines: [] }
  const lines: string[] = []
  const content = message.content.filter((part) => {
    const noted = part.type === 'text' ? linesOfNote(part.text) : []
    lines.push(...noted)
    return noted.length === 0
  })
  return lines.length > 0
    ? { message: { ...message, content }, lines }
    : { message, lines }
}

export function withDecisionNote(
  message: UserModelMessage,
  note: string,
): UserModelMessage {
  if (!note) return message
  const own =
    typeof message.content === 'string'
      ? [{ type: 'text' as const, text: message.content }]
      : message.content
  return { ...message, content: [{ type: 'text', text: note }, ...own] }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length <= max) return line
  // The end of an answer may name the exception, so the middle goes.
  const half = Math.floor((max - 3) / 2)
  return `${line.slice(0, half)}[…]${line.slice(-half)}`.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '',
  )
}

function lastPart(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `[…]${line.slice(-max)}`
}
