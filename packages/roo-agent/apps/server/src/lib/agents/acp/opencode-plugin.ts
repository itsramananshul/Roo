/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Runs inside OpenCode, not in Roo: an OpenCode plugin that makes it ask in
 * Auto and Manual. opencode-asking.ts writes it to disk (bundled by
 * opencode-plugin.macro.ts), so only Node's own modules may be used here.
 *
 * Settings alone cannot do it: in OpenCode the last matching rule wins, and
 * rules of a single agent, agent files in the project and saved "always"
 * answers all come after what Roo can set. A "deny" always stays one.
 *
 * OpenCode 1 calls `server` and lets the plugin change the finished settings;
 * OpenCode 2 calls `setup` and lets it change each decision.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, win32 } from 'node:path'

export interface OpenCodePluginOptions {
  /** File this writes once the rules are in place; Roo waits for it. */
  ready: string
  /** Name of Roo's own tool server, whose tools ask by themselves. */
  own: string
  /** Tool servers Roo hands to OpenCode besides its own. */
  servers: string[]
}

/** One line of an OpenCode 1 permission setting. */
interface Rule {
  tool: string
  pattern: string
  action: string
}

interface AgentSettings {
  disable?: boolean
  permission?: unknown
}

interface Settings {
  shell?: string
  permission?: unknown
  mcp?: Record<string, unknown>
  agent?: Record<string, AgentSettings | undefined>
}

interface PermissionDecision {
  action: string
  effect: string
  metadata?: Record<string, unknown>
}

/** The parts of OpenCode 1's own client that are used here. */
interface OpenCode1Client {
  session: {
    get(input: {
      path: { id: string }
    }): Promise<{ data?: { parentID?: string } }>
  }
  postSessionIdPermissionsPermissionId(input: {
    path: { id: string; permissionID: string }
    body: { response: 'reject' }
  }): Promise<unknown>
  /** The only way to a refusal with a reason; not part of its public side. */
  _client?: {
    post(input: {
      url: string
      path: Record<string, string>
      headers: Record<string, string>
      body: unknown
    }): Promise<{ error?: unknown }>
  }
}

interface OpenCode1Event {
  type: string
  properties: { id?: string; sessionID?: string }
}

interface OpenCode2 {
  options: unknown
  permission: {
    hook(
      name: 'evaluate',
      callback: (decision: PermissionDecision) => void,
    ): Promise<unknown>
  }
}

/** Looking, planning and passing work on: these follow the user's settings. */
const QUIET = [
  'read',
  'glob',
  'grep',
  'list',
  'lsp',
  'webfetch',
  'websearch',
  'codesearch',
  'question',
  'todowrite',
  'todoread',
  'skill',
  'task',
  'plan_enter',
  'plan_exit',
  'external_directory',
  'doom_loop',
]

/** The same for tools only OpenCode 2 has; what they start asks by itself. */
const QUIET_2 = [
  ...QUIET,
  'subagent',
  'execute',
  'structured_output',
  'opencode_list_mcp_events',
  'opencode_list_mcp_resources',
  'opencode_read_mcp_resource',
]

const SUB_AGENT_MESSAGE =
  'The user cannot be asked from a sub-agent. Leave this step to the main agent, which can ask.'
const UNKNOWN_SESSION_MESSAGE =
  'It is not clear whether the user can be asked from here, so this step was refused. Try it again, or leave it to the main agent.'
const NO_PROGRAM_MESSAGE =
  'Not run: the user could not be asked about this command, because it does not begin with a program. Begin it with one, or use PowerShell or bash.'
const SCRIPT_HEAD_MESSAGE =
  'Not run: the user could not be asked about this command. Write it without "param" or "using" at the beginning.'

export default {
  id: 'roo-asks-first',
  async server({ client }: { client: OpenCode1Client }, given: unknown) {
    const options = given as OpenCodePluginOptions
    let shell: string | undefined
    return {
      async config(settings: Settings) {
        shell = settings.shell
        askInSettings(settings, options)
        reportReady(options)
      },
      async 'tool.execute.before'(
        { tool }: { tool: string },
        { args }: { args?: { command?: unknown } },
      ) {
        if (tool !== 'bash' || typeof args?.command !== 'string') return
        args.command = askableCommand(args.command, shell)
      },
      async event({ event }: { event: OpenCode1Event }) {
        const { id, sessionID } = event.properties
        if (event.type !== 'permission.asked' || !id || !sessionID) return
        await refuseInSubAgent(client, id, sessionID)
      },
    }
  },
  async setup(context: OpenCode2) {
    const options = context.options as OpenCodePluginOptions
    const own = toolPrefix(options.own)
    const alike = prefixesLike(own, options.servers.map(toolPrefix))
    await context.permission.hook('evaluate', (decision) => {
      const { action, effect, metadata } = decision
      const isOwn =
        action.startsWith(own) && !alike.some((name) => action.startsWith(name))
      // Approves a program with all it uses, for runs with nobody there.
      const isForLater = metadata?.unattended === true
      const isQuiet = isOwn || onlyLooks(decision)
      if (effect === 'allow' && (isForLater || !isQuiet)) {
        decision.effect = 'ask'
      }
    })
    reportReady(options)
  },
}

/** Whether OpenCode 2 may do this unasked where the user's rules allow it. */
function onlyLooks({ action, metadata }: PermissionDecision): boolean {
  if (action !== 'webfetch') return QUIET_2.includes(action)
  // A script can also send and delete with it. Only scripts name a method;
  // whatever else asks for "webfetch" in OpenCode can only get.
  const { method = 'GET' } = metadata ?? {}
  return typeof method === 'string' && /^(?:get|head)$/i.test(method)
}

function reportReady({ ready }: OpenCodePluginOptions): void {
  mkdirSync(dirname(ready), { recursive: true })
  writeFileSync(ready, '')
}

/**
 * OpenCode 1 does not pass on what a sub-agent asks, so the sub-agent would
 * wait forever.
 */
async function refuseInSubAgent(
  client: OpenCode1Client,
  id: string,
  sessionID: string,
): Promise<void> {
  const { data } = await client.session
    .get({ path: { id: sessionID } })
    .catch(() => ({ data: undefined }))
  if (data && !data.parentID) return
  const message = data ? SUB_AGENT_MESSAGE : UNKNOWN_SESSION_MESSAGE
  const answer = await client._client
    ?.post({
      url: '/permission/{requestID}/reply',
      path: { requestID: id },
      headers: { 'Content-Type': 'application/json' },
      body: { reply: 'reject', message },
    })
    .catch((error: unknown) => ({ error }))
  if (answer && !answer.error) return
  await client.postSessionIdPermissionsPermissionId({
    path: { id: sessionID, permissionID: id },
    body: { response: 'reject' },
  })
}

/** Rewrites OpenCode 1's finished settings, for all agents. */
function askInSettings(
  settings: Settings,
  options: OpenCodePluginOptions,
): void {
  const own = toolPrefix(options.own)
  const servers = [...Object.keys(settings.mcp ?? {}), ...options.servers]
    .map(toolPrefix)
    .filter((name) => name !== own)
  const alike = prefixesLike(own, servers)
  // Two stars mean the same as one, but never clash with a rule of the user.
  const everyServer = (action: string) =>
    servers.map((name) => rule(`${name}**`, action))
  const users = rulesOf(settings.permission)
  const base = [rule('edit', 'ask'), rule('bash', 'ask'), ...everyServer('ask')]
  settings.permission = settingOf(asking([...base, ...users], own, alike))

  // OpenCode's own agents that may not edit: the base above would let them.
  const forEdits = users
    .filter(({ tool }) => matches('edit', tool))
    .map((one) => ({ ...one, tool: 'edit' }))
  const untouched = everyServer('deny').filter(
    ({ tool: server }) =>
      !users.some(
        ({ tool }) =>
          matches(server, tool) || tool.startsWith(server.replace('**', '')),
      ),
  )
  const kept: Record<string, Rule[]> = {
    plan: [
      rule('edit', 'deny'),
      rule('edit', 'ask', '.opencode/plans/*.md'),
      rule('edit', 'ask', '*opencode/plans/*.md'),
      ...forEdits,
    ],
    explore: [rule('edit', 'deny'), ...untouched, ...forEdits],
  }
  settings.agent ??= {}
  const { agent } = settings
  for (const name of new Set([...Object.keys(agent), ...Object.keys(kept)])) {
    if (agent[name]?.disable) continue
    const rules = [...(kept[name] ?? []), ...rulesOf(agent[name]?.permission)]
    if (rules.length === 0) continue
    agent[name] = {
      ...agent[name],
      permission: settingOf(asking(rules, own, alike)),
    }
  }
}

/**
 * The rules with every "allow" for a change turned into "ask".
 *
 * A rule such as `"*": "allow"` also speaks for tools that need no question.
 * So what the original rules say about those is added again at the end, where
 * it wins: first the quiet tools, then Roo's own. Last come servers whose
 * tools look like Roo's own, such as one called "roo x".
 */
function asking(original: Rule[], own: string, alike: string[]): Rule[] {
  const ask = original.map((one) =>
    one.action === 'allow' ? { ...one, action: 'ask' } : one,
  )
  const quiet = QUIET.flatMap((name) => {
    // OpenCode lifts a limit of its sub-agents when a rule has the exact name
    // of the tool, so that is used only where the user did.
    const tool = original.some((one) => one.tool === name)
      ? name
      : `${name.slice(0, -1)}?`
    return original
      .filter((one) => matches(name, one.tool))
      .map((one) => ({ ...one, tool }))
  })
  return [
    ...ask.filter(({ tool }) => !QUIET.includes(tool) && !tool.startsWith(own)),
    ...quiet,
    ...rulesWithin(own, original),
    ...alike.flatMap((name) => rulesWithin(name, ask)),
  ]
}

/** What the rules say about the tools whose name starts with `prefix`. */
function rulesWithin(prefix: string, rules: Rule[]): Rule[] {
  return rules.flatMap((one, index) =>
    restsAfter(prefix, one.tool).map((rest) => ({
      ...one,
      // A different number of stars each time, since a name can be used once.
      tool: `${prefix}${rest.replace(/\*+/, `*${'*'.repeat(index)}`)}`,
    })),
  )
}

/** What can be left of a pattern once `prefix` was matched by its start. */
function restsAfter(prefix: string, pattern: string): string[] {
  let rests = [pattern.replace(/\*+/g, '*')]
  for (const letter of prefix) {
    rests = rests.flatMap((rest) => {
      const after = rest.startsWith('*') ? rest.slice(1) : rest
      const isNext = after !== '' && matches(letter, after.slice(0, 1))
      return [
        ...(rest.startsWith('*') ? [rest] : []),
        ...(isNext ? [after.slice(1)] : []),
      ]
    })
  }
  return [...new Set(rests)]
}

/**
 * OpenCode asks about each program a command line starts, but not about a
 * line that starts none, such as `> notes.txt`, which empties that file.
 * Unless a program is plain to see, one that does nothing is put in front.
 * Where that is not possible the command is refused; the agent reads why.
 */
function askableCommand(command: string, shell?: string): string {
  // PowerShell takes these only at the very beginning.
  if (/^\s*(?:\[[^\]]*\]\s*)*(?:param\s*\(|using\s+[a-z])/i.test(command)) {
    throw new Error(SCRIPT_HEAD_MESSAGE)
  }
  const folder = String.raw`(?:'[^'\n]*'|"[^"$\x60\\\n]*"|[^\s;&|<>\x60$()'"]+)`
  const onlyMoves = new RegExp(
    `^\\s*(?:cd|pushd|popd)(?:[ \\t]+${folder})?\\s*$`,
  )
  if (onlyMoves.test(command)) return command
  const first = new RegExp(
    `^\\s*(?:cd[ \\t]+${folder}[ \\t]*&&\\s*)*([\\w./~-]+)(?=\\s|$)`,
  ).exec(command)?.[1]
  // On its own, a number is a value in PowerShell.
  if (first && /[a-z]/i.test(first) && !NO_PROGRAM.has(first.toLowerCase())) {
    return command
  }
  if (process.platform !== 'win32') return `true; ${command}`
  // It would only print the rest: a ";" ends nothing there.
  if (isCmd(shell)) throw new Error(NO_PROGRAM_MESSAGE)
  return `echo ""; ${command}`
}

/** Whether OpenCode 1 runs commands with Windows' cmd.exe. */
function isCmd(shell = process.env.SHELL): boolean {
  const name = win32.parse(shell ?? '').name.toLowerCase()
  if (name === 'cmd') return true
  if (/^(?:bash|dash|ksh|sh|zsh|pwsh|powershell)$/.test(name)) return false
  // Otherwise it takes PowerShell, and cmd.exe only without one.
  const folders = (process.env.PATH ?? '').split(';')
  return !folders.some((folder) =>
    ['pwsh.exe', 'powershell.exe'].some((file) =>
      existsSync(win32.join(folder, file)),
    ),
  )
}

/** Words of the shell itself, which OpenCode does not count as a program. */
const NO_PROGRAM = new Set(
  `cd chdir pushd popd push-location set-location
  if for foreach while until do case switch select function try trap begin
  process end param class enum using return throw exit break continue
  declare typeset export readonly local unset unsetenv let time coproc`.split(
    /\s+/,
  ),
)

function toolPrefix(server: string): string {
  return `${server.replace(/[^a-zA-Z0-9_-]/g, '_')}_`
}

/** Those of the prefixes that Roo's own would match as well. */
function prefixesLike(own: string, prefixes: string[]): string[] {
  return prefixes.filter((name) => name !== own && name.startsWith(own))
}

function rule(tool: string, action: string, pattern = '*'): Rule {
  return { tool, pattern, action }
}

function rulesOf(setting: unknown): Rule[] {
  if (typeof setting === 'string') return [rule('*', setting)]
  if (typeof setting !== 'object' || setting === null) return []
  return Object.entries(setting).flatMap(([tool, value]) =>
    typeof value === 'object' && value !== null
      ? Object.entries(value).map(([pattern, action]) =>
          rule(tool, String(action), pattern),
        )
      : [rule(tool, String(value))],
  )
}

/** The rules as a setting, which can hold each tool only once. */
function settingOf(rules: Rule[]): Record<string, Record<string, string>> {
  const setting: Record<string, Record<string, string>> = {}
  rules.forEach(({ tool }, index) => {
    if (rules.findLastIndex((one) => one.tool === tool) !== index) return
    // At its last place it has to repeat what the rules before it decided.
    const patterns = new Map<string, string>()
    for (const one of rules.slice(0, index + 1)) {
      if (one.tool !== tool && !(isExact(tool) && matches(tool, one.tool))) {
        continue
      }
      patterns.delete(one.pattern)
      patterns.set(one.pattern, one.action)
    }
    setting[tool] = Object.fromEntries(patterns)
  })
  return setting
}

function isExact(tool: string): boolean {
  return !/[*?]/.test(tool)
}

/** OpenCode's own comparison of a name with a pattern. */
function matches(name: string, pattern: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  const flags = process.platform === 'win32' ? 'si' : 's'
  return new RegExp(`^${source}$`, flags).test(name)
}
