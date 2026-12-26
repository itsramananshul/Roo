/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What a CLI agent's permission request (ACP session/request_permission)
 * means to the user: whether it needs a question at all, and its words.
 *
 * Agents say in different places what they want: OpenCode sends an empty
 * input with some requests and Codex names files only in the report it made
 * just before. So both are read together, and an answer is remembered only
 * for what the card could show.
 */

import type { AcpPermissionRequest, AcpxToolCall } from '@roo/acpx-ai-provider'
import { ROO_MCP_SERVER_NAME } from '../../mcp-manager/manager'
import { agentRulesIn, realTarget } from './agent-rule-files'
import { describeFiles, fileSteps, hasDiff } from './permission-files'
import {
  isRecord,
  key,
  oneLine,
  readable,
  text,
  texts,
} from './permission-values'

export interface PermissionQuestion {
  text: string
  /**
   * What the answer holds for until the run ends. Empty when the agent did
   * not say what it wants to do, or when it wants to change what agents may
   * do: such an answer counts for that request only.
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
  locations: readonly unknown[]
  content: readonly unknown[]
  /** Text the agent put on the request, such as why it asks. */
  notes: string[]
  /** The tool server that serves the tool, if one does. */
  toolServer?: { server: string; tool?: string }
}

const UNTIL = 'until this reply is finished'

/** Looking at something, or the agent's own notes: nothing is changed. */
const READING_KINDS = new Set(['read', 'search', 'think'])

const FILE_KINDS = new Set(['edit', 'delete', 'move'])
const CHANGING_KINDS = new Set([...FILE_KINDS, 'execute'])

/** Input that only a command or a change has, whatever the call says it is. */
const CHANGING_INPUT = [
  'command',
  'cmd',
  'script',
  'content',
  'contents',
  'new_string',
  'newString',
  'new_source',
  'edits',
  'patch',
  'patchText',
  'diff',
]

/** How long to wait for the report of a call the request says nothing about. */
const REPORT_WAIT_MS = 1_000
/** The same where only details, such as the folder, may be missing. */
const DETAILS_WAIT_MS = 100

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
  const { ask, again, lines = [], detail, covers, rules } = wording(call)
  const onlyForGood = !request.options.some(({ kind }) => kind === 'allow_once')
  const parts = [
    // What is not remembered must not be promised either.
    again && covers.length > 0 && !rules ? `${ask} ${again} ${UNTIL}.` : ask,
    ...(onlyForGood
      ? ['The agent cannot be allowed just once: a yes counts from now on.']
      : []),
    ...(rules
      ? [
          `Careful: ${oneLine(rules)} decides what agents may do, so this can switch off questions like this one. A yes counts for this one time only.`,
        ]
      : []),
    ...lines,
    ...(detail ? [readable(detail)] : []),
  ]
  return { text: parts.join('\n'), covers: rules ? [] : covers }
}

/**
 * How long to wait for the agent's report of the call before asking without
 * it. The report is sent before the request, but handled beside it.
 */
export function reportWaitMs(
  request: AcpPermissionRequest['raw'],
  reported: AcpxToolCall | undefined,
): number {
  const { toolCall } = request
  if (needsNoQuestion(requestedCall(request, reported))) return 0
  if (
    hasEntries(reported?.rawInput) ||
    reported?.locations?.length ||
    listOf(reported?.content).length > 0
  ) {
    return 0
  }
  return hasEntries(toolCall.rawInput) ? DETAILS_WAIT_MS : REPORT_WAIT_MS
}

function requestedCall(
  request: AcpPermissionRequest['raw'],
  reported: AcpxToolCall | undefined,
): RequestedCall {
  const { toolCall } = request
  const input = {
    ...(isRecord(reported?.rawInput) ? reported.rawInput : {}),
    ...(isRecord(toolCall.rawInput) ? toolCall.rawInput : {}),
  }
  const name = text(toolCall.name)
  const content = listOf(toolCall.content)
  return {
    name,
    kind: kindOf(name, toolCall.kind, reported?.kind),
    title: text(toolCall.title) ?? text(reported?.title),
    input,
    locations: [...listOf(toolCall.locations), ...listOf(reported?.locations)],
    content: [...content, ...listOf(reported?.content)],
    notes: (content.length > 0 ? content : listOf(reported?.content)).flatMap(
      (item) =>
        isRecord(item) && item.type === 'content' && isRecord(item.content)
          ? texts([item.content.text])
          : [],
    ),
    toolServer: toolServerOf(request, name, input),
  }
}

/** Of what the request and the report call it, the one that changes more. */
function kindOf(
  name: string | undefined,
  requested: string | null | undefined,
  reported: string | null | undefined,
): string | undefined {
  if (name === 'NotebookEdit') return 'edit'
  const kinds = [requested, reported].filter((kind) => typeof kind === 'string')
  return (
    kinds.find((kind) => CHANGING_KINDS.has(kind)) ??
    kinds.find((kind) => kind !== 'other') ??
    kinds[0]
  )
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

function needsNoQuestion(call: RequestedCall): boolean {
  const { name, kind, input, content, toolServer } = call
  if (toolServer) return toolServer.server === ROO_MCP_SERVER_NAME
  if (hasDiff(content) || CHANGING_INPUT.some((field) => field in input)) {
    return false
  }
  if (name === 'EnterPlanMode') return true
  if (kind === 'fetch') {
    // A tool server's page is for the user to open, not for the agent to read.
    if (input.serverName !== undefined) return false
    const method = text(input.method)?.toUpperCase() ?? 'GET'
    return (
      (method === 'GET' || method === 'HEAD') &&
      input.body === undefined &&
      input.data === undefined
    )
  }
  return kind !== undefined && READING_KINDS.has(kind)
}

interface Wording {
  ask: string
  /** What a yes also allows until the reply is finished; UNTIL is added. */
  again?: string
  /** Roo's own additions, above the agent's words so these cannot fake them. */
  lines?: string[]
  detail?: string
  covers: string[]
  /** The file that decides what agents may do, if this touches one. */
  rules?: string
}

function wording(call: RequestedCall): Wording {
  const { name, kind, input, toolServer } = call
  if (toolServer) return toolWording(call, toolServer)
  const command = commandOf(input)
  const address =
    name === 'SandboxNetworkAccess'
      ? text(input.host)
      : kind === 'execute'
        ? text(input.url)
        : undefined
  if (address) {
    return {
      ask: 'May the agent connect to this address?',
      again: 'It can then reach it',
      lines: [oneLine(address), ...(command ? ['For this command:'] : [])],
      detail: command,
      covers: [key('address', address)],
    }
  }
  if (command) return commandWording(call, command)
  if (FILE_KINDS.has(kind ?? '') || hasDiff(call.content)) {
    return filesWording(call)
  }
  if (name === 'ExitPlanMode') {
    return {
      ask: 'May the agent start with its plan? It still asks before it changes something.',
      detail: text(input.plan),
      covers: [],
    }
  }
  if (name === 'request_permissions' && isRecord(input.permissions)) {
    return {
      ask: `May the agent have more access ${UNTIL}?`,
      lines: accessLines(input.permissions),
      covers: [key('access', input.permissions)],
      rules: agentRulesIn(JSON.stringify(input.permissions)),
    }
  }
  return otherWording(call)
}

function commandWording({ input }: RequestedCall, command: string): Wording {
  const {
    command: _command,
    cmd: _cmd,
    cwd,
    workdir,
    // Words about the command, and OpenCode's list of folders it reaches.
    description: _description,
    timeout: _timeout,
    directories,
    patterns: _patterns,
    ...flags
  } = input
  const folder = text(cwd) ?? text(workdir)
  const outside = texts(directories)
  const same = [command, folder, flags]
  const access = input.additionalPermissions
  return {
    ask: 'May the agent run this command on your computer?',
    again: 'It can then run the same command again',
    lines: [
      ...(folder ? [`In the folder ${oneLine(folder)}`] : []),
      ...(outside.length > 0
        ? [`It also reaches ${outside.map(oneLine).join(', ')}`]
        : []),
      ...(input.dangerouslyDisableSandbox === true
        ? ["Without the agent's own protection (its sandbox)"]
        : []),
      ...(isRecord(access)
        ? ['It also gets this access:', ...accessLines(access)]
        : []),
    ],
    detail: command,
    // OpenCode asks for the folders and then for the command: one card.
    covers: [
      key('command', same),
      ...(outside.length > 0 ? [key('folders', [same, outside])] : []),
    ],
    rules:
      agentRulesIn(command) ??
      [folder ?? '', ...outside].map(agentRulesIn).find(Boolean),
  }
}

function filesWording(call: RequestedCall): Wording {
  const steps = fileSteps(call)
  const actions = new Set(steps.map(({ action }) => action))
  const [only] = actions
  const verb =
    actions.size === 1 && only !== 'unsure'
      ? only
      : call.kind === 'delete' || call.kind === 'move'
        ? call.kind
        : actions.has('delete') || actions.has('unsure')
          ? 'change or delete'
          : 'change'
  if (steps.length === 0) {
    return {
      ask: `May the agent ${verb} files on your computer? It does not say which.`,
      detail: aboutOf(call),
      covers: [],
    }
  }
  const { lines, covers, rules } = describeFiles(steps)
  const [these, them] =
    steps.length === 1
      ? ['this file', 'it']
      : [`these ${steps.length} files`, 'them']
  return {
    ask: `May the agent ${verb} ${these} on your computer?`,
    again:
      actions.size === 1
        ? `It can then ${verb} ${them}`
        : 'It can then do the same with them',
    lines,
    covers,
    rules,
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
  const detail = shown(given)
  return {
    ask: `May the agent use the tool "${oneLine(tool)}" from "${oneLine(server)}"?`,
    again: 'It can then make the same call again',
    detail,
    covers: [key('tool', [server, tool, given])],
    rules: detail && agentRulesIn(detail),
  }
}

function otherWording(call: RequestedCall): Wording {
  const { name, title, input } = call
  // OpenCode's guard against an agent that goes round in circles.
  if (title === 'doom_loop' && text(input.tool)) {
    return {
      ask: 'The agent made the same call several times in a row. May it go on?',
      again: 'It can then make this call again',
      lines: [oneLine(String(input.tool))],
      detail: isRecord(input.input) ? shown(input.input) : undefined,
      covers: [key('repeat', [input.tool, input.input])],
    }
  }
  const detail = [aboutOf(call), shown(input)].filter(Boolean).join('\n')
  if (!detail) {
    return {
      ask: 'The agent asks for permission, but does not say for what. Allow it?',
      covers: [],
    }
  }
  return {
    ask: 'May the agent do this?',
    again: 'It can then do the same again',
    detail,
    // A title alone does not tell one call from the next.
    covers: hasEntries(input) ? [key('other', [name, title, input])] : [],
    rules: agentRulesIn(detail),
  }
}

/** What there is to read about a call besides its input. */
function aboutOf({ title, notes, locations }: RequestedCall): string {
  const paths = locations.flatMap((location) =>
    isRecord(location) ? texts([location.path]) : [],
  )
  return [
    ...(title ? [title] : []),
    ...notes,
    ...new Set(paths.map(oneLine)),
  ].join('\n')
}

/** Codex's description of extra access, in words. */
function accessLines(access: Record<string, unknown>): string[] {
  const { fileSystem, network, ...unknown } = access
  const files = isRecord(fileSystem) ? fileSystem : {}
  const lines = [
    ...texts(files.read).map((path) => placeLine('Read', path)),
    ...texts(files.write).map((path) => placeLine('Change', path)),
    ...listOf(files.entries).map((entry) => {
      if (!isRecord(entry)) return `Other: ${oneLine(String(entry))}`
      const { access: how, path } = entry
      const word =
        how === 'write' ? 'Change' : how === 'read' ? 'Read' : `Other (${how})`
      const place = isRecord(path) ? (path.path ?? path.pattern) : path
      return placeLine(oneLine(word), text(place) ?? JSON.stringify(path))
    }),
    ...(isRecord(network) && network.enabled === true
      ? ['Use the internet']
      : []),
    ...(hasEntries(unknown) ? [`Other: ${JSON.stringify(unknown)}`] : []),
  ]
  return lines.length > 0 ? [...new Set(lines)] : ['It does not say to what.']
}

function placeLine(word: string, path: string): string {
  const real = realTarget(path)
  return `${word}: ${oneLine(path)}${real ? ` (this leads to ${oneLine(real)})` : ''}`
}

function commandOf(input: Record<string, unknown>): string | undefined {
  const command = input.command ?? input.cmd
  return Array.isArray(command) ? text(command.join(' ')) : text(command)
}

function shown(input: Record<string, unknown>): string | undefined {
  return hasEntries(input) ? JSON.stringify(input, null, 2) : undefined
}

function hasEntries(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length > 0
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}
