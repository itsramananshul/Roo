/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What a CLI agent's permission request (ACP session/request_permission)
 * means to the user: whether it needs a question at all, and its words.
 */

import type { AcpPermissionRequest, AcpxToolCall } from '@roo/acpx-ai-provider'
import { MAX_ASK_QUESTION_CHARS } from '../../ask-user/ask-user-broker'
import { ROO_MCP_SERVER_NAME } from '../../mcp-manager/manager'

export interface PermissionQuestion {
  text: string
  /**
   * What the answer holds for until the run ends. Empty when the agent did
   * not say what it wants to do: such an answer counts for that request only.
   */
  covers: readonly string[]
}

/** The request together with what the agent reported about the call before. */
interface RequestedCall {
  /** The agent's own name for the tool, where it gives one. */
  name?: string
  kind?: string
  title?: string
  input: Record<string, unknown>
  paths: string[]
  /** Text the agent put on the request, such as why it asks. */
  notes: string[]
  /** The tool server that serves the tool, if one does. */
  toolServer?: { server: string; tool?: string }
}

const UNTIL = 'until this reply is finished'

/** Looking at something, or the agent's own notes: nothing is changed. */
const READING_KINDS = new Set(['read', 'search', 'think'])

/**
 * The question for a request, or undefined when it needs none: it only reads,
 * or it is one of Roo's own tools, which follow the access mode themselves.
 */
export function permissionQuestion(
  request: AcpPermissionRequest['raw'],
  reported?: AcpxToolCall,
): PermissionQuestion | undefined {
  const call = requestedCall(request, reported)
  if (needsNoQuestion(call)) return undefined
  const { ask, lines = [], detail = '', covers } = wording(call)
  const onlyForGood = !request.options.some(({ kind }) => kind === 'allow_once')
  const intro = [
    ask,
    ...(onlyForGood
      ? ['The agent cannot be allowed just once: a yes counts from now on.']
      : []),
    ...lines,
  ].join('\n')
  return { text: withDetail(intro, detail), covers }
}

/** Whether Roo needs more than the request itself to say what it is about. */
export function isUnexplained(request: AcpPermissionRequest['raw']): boolean {
  const { rawInput, locations } = request.toolCall
  return !isRecord(rawInput) && !locations?.length
}

function requestedCall(
  request: AcpPermissionRequest['raw'],
  reported: AcpxToolCall | undefined,
): RequestedCall {
  const { toolCall } = request
  const input = isRecord(toolCall.rawInput)
    ? toolCall.rawInput
    : isRecord(reported?.rawInput)
      ? reported.rawInput
      : {}
  const locations = toolCall.locations?.length
    ? toolCall.locations
    : reported?.locations
  const content: unknown = toolCall.content?.length
    ? toolCall.content
    : reported?.content
  const paths = new Set<string>()
  const notes: string[] = []
  for (const location of Array.isArray(locations) ? locations : []) {
    const path = text((location as { path?: unknown }).path)
    if (path) paths.add(path)
  }
  for (const item of Array.isArray(content) ? content : []) {
    if (!isRecord(item)) continue
    const path = item.type === 'diff' ? text(item.path) : undefined
    if (path) paths.add(path)
    const note =
      item.type === 'content' && isRecord(item.content)
        ? text(item.content.text)
        : undefined
    if (note) notes.push(note)
  }
  if (paths.size === 0) {
    const path =
      text(input.file_path) ?? text(input.filePath) ?? text(input.path)
    if (path) paths.add(path)
  }
  const name = text(toolCall.name)
  return {
    name,
    kind: toolCall.kind ?? reported?.kind,
    title: text(toolCall.title) ?? text(reported?.title),
    input,
    paths: [...paths],
    notes,
    toolServer: toolServerOf(request, name, input),
  }
}

/**
 * The tool server behind the call, from the fields the adapters fill in for
 * it. Never from the title: for a command that is the command itself.
 */
function toolServerOf(
  request: AcpPermissionRequest['raw'],
  name: string | undefined,
  input: Record<string, unknown>,
): RequestedCall['toolServer'] {
  // Codex
  if (request._meta?.is_mcp_tool_approval === true) {
    return {
      server: text(input.server) ?? text(input.serverName) ?? 'unknown',
      tool: text(input.tool),
    }
  }
  // Claude Code: mcp__<server>__<tool>, and the server's real name beside it.
  const [, server, tool] = /^mcp__(.+?)__(.+)$/s.exec(name ?? '') ?? []
  if (!server || !tool) return undefined
  const claude = request.toolCall._meta?.claudeCode
  const real =
    isRecord(claude) && isRecord(claude.mcpServer)
      ? text(claude.mcpServer.name)
      : undefined
  // Without it, a server called "roo__x" would look like Roo's own.
  const unsure = !real && tool.includes('__')
  return { server: real ?? (unsure ? `${server}__` : server), tool }
}

function needsNoQuestion({
  name,
  kind,
  input,
  toolServer,
}: RequestedCall): boolean {
  if (toolServer) return toolServer.server === ROO_MCP_SERVER_NAME
  if (name === 'EnterPlanMode') return true
  // A tool server's page is for the user to open, not for the agent to read.
  if (kind === 'fetch') return input.serverName === undefined
  return kind !== undefined && READING_KINDS.has(kind)
}

interface Wording {
  ask: string
  /** Roo's own additions, above the agent's words so these cannot fake them. */
  lines?: string[]
  detail?: string
  covers: string[]
}

function wording(call: RequestedCall): Wording {
  const { name, kind, input, toolServer } = call
  if (toolServer) return toolWording(call, toolServer)
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    return filesWording(kind === 'edit' ? 'change' : kind, call.paths)
  }
  const address =
    name === 'SandboxNetworkAccess'
      ? text(input.host)
      : kind === 'execute'
        ? text(input.url)
        : undefined
  const command = commandOf(input)
  if (address) {
    return {
      ask: `May the agent connect to this address? It can then reach it ${UNTIL}.`,
      lines: [oneLine(address), ...(command ? ['For this command:'] : [])],
      detail: command,
      covers: [key('address', address)],
    }
  }
  if (command) {
    const { description: _changes, ...same } = input
    const folder = text(input.cwd)
    return {
      ask: `May the agent run this command on your computer? It can then run the same command again ${UNTIL}.`,
      lines: [
        ...(folder ? [`In the folder ${oneLine(folder)}`] : []),
        ...(isRecord(input.additionalPermissions)
          ? [`It also gets access to: ${accessOf(call)}`]
          : []),
      ],
      detail: command,
      covers: [key('command', same)],
    }
  }
  if (name === 'ExitPlanMode') {
    return {
      ask: 'May the agent start with its plan? It still asks before it changes something.',
      detail: text(input.plan),
      covers: [],
    }
  }
  const about = [call.title, ...call.notes, ...call.paths.map(oneLine)]
    .filter((line) => line !== undefined)
    .join('\n')
  return about
    ? {
        ask: `May the agent do this? It can then do the same again ${UNTIL}.`,
        detail: about,
        covers: [key('other', [name, about, input])],
      }
    : {
        ask: 'The agent asks for permission, but does not say for what. Allow it?',
        covers: [],
      }
}

function toolWording(
  { input, notes }: RequestedCall,
  { server, tool }: NonNullable<RequestedCall['toolServer']>,
): Wording {
  if (!tool) {
    return {
      ask: `May the agent use a tool from "${oneLine(server)}"?`,
      detail: text(input.description) ?? notes.join('\n'),
      covers: [],
    }
  }
  const given = isRecord(input.arguments) ? input.arguments : input
  return {
    ask: `May the agent use the tool "${oneLine(tool)}" from "${oneLine(server)}"? It can then make the same call again ${UNTIL}.`,
    detail:
      Object.keys(given).length > 0
        ? JSON.stringify(given, null, 2)
        : undefined,
    covers: [key('tool', [server, tool, given])],
  }
}

function filesWording(
  verb: 'change' | 'delete' | 'move',
  paths: readonly string[],
): Wording {
  if (paths.length === 0) {
    return {
      ask: `May the agent ${verb} files on your computer? It does not say which.`,
      covers: [],
    }
  }
  const [these, them] =
    paths.length === 1
      ? ['this file', 'it']
      : [`these ${paths.length} files`, 'them']
  return {
    ask: `May the agent ${verb} ${these} on your computer? It can then ${verb} ${them} ${UNTIL}.`,
    detail: paths.map(oneLine).join('\n'),
    covers: paths.map((path) => key(verb, path)),
  }
}

/** The extra access a command asks for, as far as it is about files. */
function accessOf({ paths, notes }: RequestedCall): string {
  return [...paths, ...notes].map(oneLine).join(', ') || 'more than usual'
}

function commandOf(input: Record<string, unknown>): string | undefined {
  const { command } = input
  return Array.isArray(command) ? text(command.join(' ')) : text(command)
}

/**
 * The card shows a limited number of characters. What does not fit is left
 * out of the middle and said so, since nobody can allow what is hidden.
 */
function withDetail(intro: string, detail: string | undefined): string {
  if (!detail) return clip(intro, MAX_ASK_QUESTION_CHARS)
  const start = clip(intro, MAX_ASK_QUESTION_CHARS / 2)
  return `${start}\n${clip(readable(detail), MAX_ASK_QUESTION_CHARS - start.length - 1)}`
}

const ROOM_FOR_GAP = 80

function clip(value: string, room: number): string {
  if (value.length <= room) return value
  const kept = room - ROOM_FOR_GAP
  const head = Math.ceil(kept / 2)
  const tail = kept - head
  const left = value.length - kept
  return `${value.slice(0, head)}\n[… ${left} characters are not shown here …]\n${value.slice(-tail)}`
}

/** Shows signs that hide or turn round parts of a text. */
function readable(value: string): string {
  return value
    .replaceAll('\r\n', '\n')
    .replace(/[^\n\t\P{Cc}]|[\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD')
}

function oneLine(value: string): string {
  return readable(value).replace(/[\n\t]/g, '\uFFFD')
}

function key(kind: string, value: unknown): string {
  return JSON.stringify([kind, value])
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
