/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Turns a finished conversation into a playbook: readable Markdown steps a
 * person can edit and an agent can follow later.
 *
 * Input is the stored conversation (AI SDK UIMessages). Tool calls appear as
 * `tool-<name>` parts for native agents and `dynamic-tool` parts (titled
 * "roo: act", or with an MCP prefix such as `mcp__roo__act`) for ACP agents;
 * all are normalised to the bare browser tool name. Element refs ("e12") mean
 * nothing outside the run, so the recorder reads the snapshot lines the run
 * itself saw (`- textbox "Email" [ref=e12]`) and names elements by role and
 * label.
 *
 * Everything that leaves here is credential-safe: values typed into password,
 * code or card fields are replaced, anything the credential guard recognises
 * is redacted, and sensitive URL parameters are blanked.
 */

import {
  unwrapRooToolCall,
  unwrapToolRunCall,
} from '@roo/shared/mcp/agent-tool-call'
import type { UIMessage } from 'ai'
import { partsOf } from '../../agent/message-validation'
import {
  type ConversationStore,
  DbConversationStore,
  type ForkAnchorHint,
  resolveForkAnchor,
} from '../conversations/conversation-store'
import { REDACTED, redactSecrets } from '../memory/credential-guard'

export interface RecordedPlaybook {
  /** Suggested name, derived from the original request. */
  name: string
  description: string
  /** Markdown: request, numbered steps, outcome. */
  steps: string
  /** Number of recorded actions (observations excluded). */
  actionCount: number
}

export interface BuildPlaybookDeps {
  conversations?: Pick<ConversationStore, 'get'>
}

/**
 * Size bounds on individual fields, so one huge typed value or request does
 * not bloat a step. Every step of the run is kept (no step cap); repeated
 * look-only calls already collapse into one step.
 */
const MAX_VALUE_CHARS = 160
const MAX_REQUEST_CHARS = 1500
const MAX_OUTCOME_CHARS = 600
const MAX_OUTPUT_SCAN_CHARS = 200_000
const MAX_NAME_CHARS = 60

/** Tools whose calls are about playbooks or memory themselves, not the task. */
const META_TOOLS = new Set([
  'playbook_list',
  'playbook_run',
  'playbook_save',
  'playbook_replay',
  'site_notes',
])

/** Look-only tools: repeated calls collapse into a single step. */
const OBSERVATION_LABELS: Record<string, string> = {
  snapshot: 'Look at the page',
  screenshot: 'Look at the page',
}

/** Field labels whose typed values must never be recorded. */
const SENSITIVE_FIELD =
  /pass(?:word|code|phrase)?|pwd|secret|token|api.?key|\bpin\b|otp|one.?time|verification|security code|2fa|mfa|cvv|cvc|csc|card.?number|credit.?card|\bssn\b|social security|routing|account number|iban/i

/** URL query parameters whose values are credentials or one-time codes. */
const SENSITIVE_PARAM =
  /^(?:.*token.*|.*secret.*|.*password.*|pass|pwd|key|api_?key|apikey|auth|code|otp|sig|signature|session|sessionid|sid|jwt|credential.*)$/i

interface ElementInfo {
  role: string
  name: string
}

interface Step {
  text: string
  /** Observation steps merge with an identical neighbour. */
  observation?: string
  count: number
}

interface ToolCall {
  name: string
  input: Record<string, unknown>
  output: unknown
  state?: string
}

/** `mcp__roo__act` / `roo_mcp__act` → `act`. A title in words stays whole. */
export function normalizeToolName(raw: string): string {
  if (/\s/.test(raw)) return raw
  const index = raw.lastIndexOf('__')
  return index >= 0 ? raw.slice(index + 2) : raw
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function toolCallFromPart(part: UIMessage['parts'][number]): ToolCall | null {
  const record = part as unknown as Record<string, unknown>
  const type = typeof record.type === 'string' ? record.type : ''
  let rawName: string | null = null
  if (type === 'dynamic-tool') {
    rawName = typeof record.toolName === 'string' ? record.toolName : null
  } else if (type.startsWith('tool-')) {
    rawName = type.slice('tool-'.length)
  }
  if (!rawName) return null
  const call = unwrapRooToolCall(rawName, asRecord(record.input))
  const { name, input } = unwrapToolRunCall(call.name, call.input)
  return {
    name: normalizeToolName(name),
    input: asRecord(input),
    output: record.output,
    state: typeof record.state === 'string' ? record.state : undefined,
  }
}

/** An ACP agent's tool result is stored as JSON text; anything else as it is. */
function parsedOutput(output: unknown): unknown {
  if (typeof output !== 'string' || !/^\s*[[{]/.test(output)) return output
  try {
    return JSON.parse(output)
  } catch {
    return output
  }
}

/** Every string inside a tool output, bounded, for ref scanning. */
function outputText(output: unknown): string {
  const chunks: string[] = []
  let size = 0
  const visit = (value: unknown, depth: number) => {
    if (size > MAX_OUTPUT_SCAN_CHARS || depth > 6) return
    if (typeof value === 'string') {
      chunks.push(value)
      size += value.length
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) visit(item, depth + 1)
    }
  }
  visit(parsedOutput(output), 0)
  return chunks.join('\n').slice(0, MAX_OUTPUT_SCAN_CHARS)
}

/**
 * A snapshot line (`- textbox "Email" [ref=e1]`), or a line of the diff an act
 * result shows, where `+`, `-` or a space stands in front instead of the bullet.
 */
const REF_LINE =
  /(-\s+|^[+ ] +)([a-zA-Z]+)(?:\s+("(?:[^"\\\n]|\\.)*"))?[^\n]*?\[ref=(e\d+)\]/gm

/** Learns `ref → role + label` from snapshot-style lines in a tool output. */
function collectRefs(text: string, refs: Map<string, ElementInfo>): void {
  const added = new Set<string>()
  for (const match of text.matchAll(REF_LINE)) {
    const [, start, role, quoted, ref] = match
    // In a diff, the line a ref has now wins over the one it had before.
    if (start.startsWith('+')) added.add(ref)
    else if (added.has(ref)) continue
    let name = ''
    if (quoted) {
      try {
        name = JSON.parse(quoted) as string
      } catch {
        name = quoted.slice(1, -1)
      }
    }
    refs.set(ref, { role: role.toLowerCase(), name })
  }
}

function oneLine(value: string, max = MAX_VALUE_CHARS): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed
}

function quote(value: string): string {
  return `"${oneLine(redactSecrets(value)).replaceAll('"', "'")}"`
}

function describeElement(ref: unknown, refs: Map<string, ElementInfo>): string {
  if (typeof ref !== 'string' || !ref) return 'the element'
  const info = refs.get(ref)
  if (!info) return 'the element'
  return info.name ? `the ${info.role} ${quote(info.name)}` : `the ${info.role}`
}

function isSensitiveElement(info: ElementInfo | undefined): boolean {
  if (!info) return false
  return isSensitiveFieldLabel(info.name)
}

/** Whether a field's label says it holds a password, code, key or card number. */
export function isSensitiveFieldLabel(label: string): boolean {
  return SENSITIVE_FIELD.test(label)
}

/**
 * Whether a typed value should be hidden even though its field label looked
 * harmless: anything the guard recognises, or a token-shaped string mixing
 * letters, digits and symbols with no spaces, which is what passwords and
 * keys look like and ordinary search text rarely does.
 */
export function looksLikeTypedSecret(value: string): boolean {
  if (redactSecrets(value) !== value) return true
  const trimmed = value.trim()
  if (trimmed.length < 8 || /\s/.test(trimmed)) return false
  if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(trimmed)) return false
  if (/^https?:\/\//i.test(trimmed)) return false
  return (
    /[a-z]/i.test(trimmed) && /\d/.test(trimmed) && /[^a-z0-9]/i.test(trimmed)
  )
}

function typedValue(value: unknown, field: ElementInfo | undefined): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (isSensitiveElement(field) || looksLikeTypedSecret(text)) {
    return REDACTED
  }
  return quote(text)
}

/** A URL with credential-bearing query values and userinfo blanked. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(key)) url.searchParams.set(key, 'REDACTED')
    }
    return redactSecrets(url.toString().replaceAll('REDACTED', REDACTED))
  } catch {
    return redactSecrets(raw)
  }
}

function scalarArgs(input: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (key === 'page' || value === undefined || value === null) continue
    if (typeof value === 'string') {
      if (SENSITIVE_FIELD.test(key) || SENSITIVE_PARAM.test(key)) {
        parts.push(`${key}=${REDACTED}`)
      } else if (/url/i.test(key)) {
        parts.push(`${key}=${quote(redactUrl(value))}`)
      } else {
        parts.push(`${key}=${typedValue(value, undefined)}`)
      }
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${value}`)
    }
    if (parts.length >= 3) break
  }
  return parts.join(', ')
}

/**
 * A coding agent titles a step with its arguments ("Fetch https://…", or the
 * command itself), so what scalarArgs hides must not show up in the name.
 */
function toolTitle({ name, input }: ToolCall): string {
  let title = name
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' || /url/i.test(key)) continue
    if (looksLikeTypedSecret(value)) {
      title = title.replaceAll(value.trim(), REDACTED)
    }
  }
  title = title.replace(/https?:\/\/[^\s"'`]+/g, redactUrl)
  return oneLine(redactSecrets(title)).replaceAll('`', "'")
}

/**
 * The step for one tool call, or null when the call should not appear (a
 * meta tool, or a failed call the run moved past).
 */
function describeCall(
  call: ToolCall,
  refs: Map<string, ElementInfo>,
  focused: { ref?: string },
): Step | null {
  const { name, input } = call
  if (META_TOOLS.has(name)) return null
  if (call.state === 'output-error' || call.state === 'output-denied') {
    return null
  }
  const output = parsedOutput(call.output)
  if (
    output &&
    typeof output === 'object' &&
    !Array.isArray(output) &&
    (output as Record<string, unknown>).isError === true
  ) {
    return null
  }

  const observation = OBSERVATION_LABELS[name]
  if (observation) return { text: observation, observation, count: 1 }

  const step = (text: string): Step => ({ text, count: 1 })
  switch (name) {
    case 'navigate':
      return describeNavigate(input)
    case 'tabs':
      return describeTabs(input)
    case 'act':
      return describeAct(input, refs, focused, outputText(call.output))
    case 'read':
      return {
        text:
          typeof input.selector === 'string'
            ? `Read the page content in ${quote(input.selector)}`
            : 'Read the page content',
        observation: `read:${input.selector ?? ''}`,
        count: 1,
      }
    case 'grep':
      return step(
        typeof input.pattern === 'string'
          ? `Search the page for ${quote(input.pattern)}`
          : 'Search the page',
      )
    case 'wait':
      return step(
        typeof input.value === 'string' || typeof input.value === 'number'
          ? `Wait for ${typeof input.for === 'string' ? `${input.for} ` : ''}${quote(String(input.value))}`
          : 'Wait for the page to settle',
      )
    case 'evaluate':
    case 'run':
      return step(
        typeof input.code === 'string'
          ? `Run a script: \`${oneLine(redactSecrets(input.code), 80).replaceAll('`', "'")}\``
          : 'Run a script on the page',
      )
    case 'download':
      return step(`Download ${describeElement(input.ref, refs)}`)
    case 'upload':
      return step(`Upload a file to ${describeElement(input.ref, refs)}`)
    case 'history':
      return {
        text: 'Check the browsing history',
        observation: 'history',
        count: 1,
      }
    default: {
      const args = scalarArgs(input)
      return step(`Use \`${toolTitle(call)}\`${args ? ` (${args})` : ''}`)
    }
  }
}

function describeNavigate(input: Record<string, unknown>): Step {
  const action = typeof input.action === 'string' ? input.action : 'url'
  const text =
    action === 'back'
      ? 'Go back to the previous page'
      : action === 'forward'
        ? 'Go forward'
        : action === 'reload'
          ? 'Reload the page'
          : typeof input.url === 'string'
            ? `Open ${redactUrl(input.url)}`
            : 'Open the page'
  return { text, count: 1 }
}

function describeTabs(input: Record<string, unknown>): Step {
  const action = typeof input.action === 'string' ? input.action : 'list'
  if (action === 'new') {
    return {
      text:
        typeof input.url === 'string'
          ? `Open a new tab at ${redactUrl(input.url)}`
          : 'Open a new tab',
      count: 1,
    }
  }
  if (action === 'close') return { text: 'Close the tab', count: 1 }
  return { text: 'Check the open tabs', observation: 'tabs', count: 1 }
}

const PASSWORD_READBACK =
  /^(?:Focused field|Field (e\d+)) \(password\) now holds/gm

/**
 * The password fields an act result says it typed into: their refs, and ''
 * for the focused one. The label of a field does not always tell.
 */
function passwordFields(output: string): Set<string> {
  const matches = output.matchAll(PASSWORD_READBACK)
  return new Set([...matches].map(([, ref]) => ref ?? ''))
}

function describeAct(
  input: Record<string, unknown>,
  refs: Map<string, ElementInfo>,
  focused: { ref?: string },
  output: string,
): Step {
  const passwords = passwordFields(output)
  const kind = typeof input.kind === 'string' ? input.kind : 'click'
  const element = describeElement(input.ref, refs)
  const step = (text: string): Step => ({ text, count: 1 })
  const entered = (value: unknown, ref: unknown): string => {
    const known = typeof ref === 'string' ? ref : ''
    return passwords.has(known) ? REDACTED : typedValue(value, refs.get(known))
  }
  // `type` without a ref goes to whatever has focus, so remember what was last
  // clicked or focused: that is the field whose sensitivity decides redaction.
  // With a ref that cannot take the keyboard it goes there too (see act.ts).
  if (
    ['click', 'focus', 'fill', 'type', 'press'].includes(kind) &&
    typeof input.ref === 'string' &&
    !output.includes('cannot take the keyboard itself')
  ) {
    focused.ref = input.ref
  }
  if (kind === 'click_at' || kind === 'type_at' || kind === 'hover_at') {
    focused.ref = undefined
  }

  switch (kind) {
    case 'click':
      return step(`Click ${element}`)
    case 'click_at':
      return step(`Click at (${input.x}, ${input.y})`)
    case 'type': {
      const typed =
        passwords.size || isSensitiveElement(refs.get(String(input.ref)))
          ? REDACTED
          : entered(input.text, focused.ref)
      const target = focused.ref
        ? describeElement(focused.ref, refs)
        : 'the focused field'
      return step(`Type ${typed} into ${target}`)
    }
    case 'type_at':
      return step(
        `Type ${entered(input.text, undefined)} at (${input.x}, ${input.y})`,
      )
    case 'fill': {
      if (Array.isArray(input.fields) && input.fields.length) {
        const entries = input.fields.map((entry) => {
          const field = asRecord(entry)
          return `${describeElement(field.ref, refs)} with ${entered(field.value, field.ref)}`
        })
        return step(`Fill ${entries.join('; ')}`)
      }
      return step(`Fill ${element} with ${entered(input.value, input.ref)}`)
    }
    case 'press': {
      const key = typeof input.key === 'string' ? input.key : 'a key'
      const typed = /^(shift\+)?.$/iu.test(key)
      const secret =
        passwords.size > 0 ||
        [input.ref, focused.ref].some((ref) =>
          isSensitiveElement(refs.get(String(ref))),
        )
      return step(`Press ${typed && secret ? REDACTED : oneLine(key, 40)}`)
    }
    case 'hover':
      return step(`Hover over ${element}`)
    case 'focus':
      return step(`Focus ${element}`)
    case 'check':
      return step(`Check ${element}`)
    case 'uncheck':
      return step(`Uncheck ${element}`)
    case 'select': {
      const info =
        typeof input.ref === 'string' ? refs.get(input.ref) : undefined
      return step(`Select ${typedValue(input.value, info)} in ${element}`)
    }
    case 'scroll':
      return step(
        `Scroll ${typeof input.direction === 'string' ? input.direction : 'down'}${typeof input.ref === 'string' ? ` in ${element}` : ''}`,
      )
    case 'drag':
      return step(
        `Drag ${element} to ${describeElement(input.targetRef, refs)}`,
      )
    case 'drag_at':
      return step('Drag on the page')
    default:
      return step(`Interact with ${element} (${oneLine(kind, 20)})`)
  }
}

function messageText(message: UIMessage): string {
  return partsOf(message)
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim()
}

/** First line of the request, cut at a word boundary. */
function suggestName(request: string): string {
  const firstLine =
    request
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  const cleaned = redactSecrets(firstLine).replace(/[.!?:;,]+$/, '')
  if (!cleaned) return 'Recorded playbook'
  if (cleaned.length <= MAX_NAME_CHARS) return cleaned
  const cut = cleaned.slice(0, MAX_NAME_CHARS)
  const space = cut.lastIndexOf(' ')
  return `${(space > 20 ? cut.slice(0, space) : cut).trim()}…`
}

function pushStep(steps: Step[], next: Step): void {
  const last = steps[steps.length - 1]
  if (last?.observation && last.observation === next.observation) {
    last.count += next.count
    return
  }
  steps.push(next)
}

/** Request, every numbered step and outcome, all redacted. */
function renderMarkdown(request: string, steps: Step[], outcome: string) {
  const lines: string[] = ['## Request', '']
  lines.push(
    request
      ? oneLine(redactSecrets(request), MAX_REQUEST_CHARS)
      : '(no request recorded)',
  )
  lines.push('', '## Steps', '')
  if (!steps.length) {
    lines.push('1. No browser actions were recorded; follow the request.')
  }
  steps.forEach((step, index) => {
    const times = step.count > 1 ? ` (×${step.count})` : ''
    lines.push(`${index + 1}. ${step.text}${times}`)
  })
  if (outcome) {
    lines.push(
      '',
      '## Expected outcome',
      '',
      oneLine(redactSecrets(outcome), MAX_OUTCOME_CHARS),
    )
  }
  return lines.join('\n')
}

/** What the recorder accumulates while walking a conversation. */
interface RecorderState {
  refs: Map<string, ElementInfo>
  focused: { ref?: string }
  steps: Step[]
  request: string
  outcome: string
  actionCount: number
}

function recordUserMessage(message: UIMessage, state: RecorderState): void {
  const text = messageText(message)
  if (!text) return
  if (!state.request) {
    state.request = text
    return
  }
  pushStep(state.steps, {
    text: `Follow the user's follow-up: ${quote(text)}`,
    count: 1,
  })
}

function recordAssistantMessage(
  message: UIMessage,
  state: RecorderState,
): void {
  for (const part of partsOf(message)) {
    if (part.type === 'text' && part.text.trim()) {
      state.outcome = part.text.trim()
      continue
    }
    const call = toolCallFromPart(part)
    if (!call) continue
    // Describe first, then learn refs from the output: an action's own
    // result describes the page after it, not the element it acted on.
    const step = describeCall(call, state.refs, state.focused)
    if (step) {
      pushStep(state.steps, step)
      if (!step.observation) state.actionCount++
    }
    if (call.output !== undefined) {
      collectRefs(outputText(call.output), state.refs)
    }
  }
}

/**
 * Builds a playbook from conversation messages, up to and including
 * `upToMessageId` when given. Pure: the caller supplies the messages.
 */
export function recordPlaybookFromMessages(
  messages: UIMessage[],
  upToMessageId?: string,
): RecordedPlaybook {
  let scoped = messages
  if (upToMessageId) {
    const index = messages.findIndex((message) => message.id === upToMessageId)
    if (index >= 0) scoped = messages.slice(0, index + 1)
  }

  const state: RecorderState = {
    refs: new Map(),
    focused: {},
    steps: [],
    request: '',
    outcome: '',
    actionCount: 0,
  }
  for (const message of scoped) {
    if (message.role === 'user') recordUserMessage(message, state)
    else if (message.role === 'assistant')
      recordAssistantMessage(message, state)
  }

  const { request } = state
  return {
    name: suggestName(request),
    description: request
      ? oneLine(redactSecrets(request), 200)
      : 'Recorded from a conversation',
    steps: renderMarkdown(request, state.steps, state.outcome),
    actionCount: state.actionCount,
  }
}

export type BuildPlaybookResult =
  | { ok: true; playbook: RecordedPlaybook }
  | { ok: false; reason: 'conversation_not_found' | 'message_not_found' }

/**
 * Reads the stored conversation and records it, up to and including the
 * anchor message when one is named. The anchor resolves exactly as a fork
 * does: by stored id, else by the role/text/position hint (a live panel knows
 * the message by a client id the server never stored). An anchor that cannot
 * be resolved is refused rather than widened to the whole conversation.
 *
 * `conversation_not_found` covers an incognito chat that was never persisted.
 */
export async function buildPlaybookFromConversation(
  conversationId: string,
  anchor: { messageId?: string; hint?: ForkAnchorHint } = {},
  deps: BuildPlaybookDeps = {},
): Promise<BuildPlaybookResult> {
  const store = deps.conversations ?? new DbConversationStore()
  const conversation = await store.get(conversationId)
  if (!conversation) return { ok: false, reason: 'conversation_not_found' }
  if (!anchor.messageId) {
    return {
      ok: true,
      playbook: recordPlaybookFromMessages(conversation.messages),
    }
  }
  const upTo = resolveForkAnchor(
    conversation.messages,
    anchor.messageId,
    anchor.hint,
  )
  if (!upTo) return { ok: false, reason: 'message_not_found' }
  return {
    ok: true,
    playbook: recordPlaybookFromMessages(conversation.messages, upTo),
  }
}
