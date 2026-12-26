/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Finds coding-agent CLIs installed on this computer and adds the ones that are
 * not yet configured as ACP agents. Backs `POST /agents/scan`.
 *
 *   resolveScanEnvironment()   login-shell PATH + inherited PATH (+ installer dirs)
 *          │
 *   detectInstalledClis()      locate each KNOWN_ACP_CLIS binary, read `--version`,
 *          │                   and for custom CLIs read `--help` to pick the ACP mode
 *   scanAndAddAgents()         match against saved agents, create only the missing
 *
 * The server is often launched from a GUI with a minimal PATH, so the search
 * uses the same login-shell PATH the custom-agent launcher prepends when it
 * spawns (host-acp/launcher.ts). Detection only runs `--version` and `--help`;
 * it never starts an agent session or talks to a model. Existing agents are
 * read, never modified or deleted.
 */

import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AcpAgentDefinition } from '../agent-types'
import { splitCommandLine } from '../host-acp/parse-command'
import { loadLoginShellPath, mergePath } from '../host-acp/resolve-login-path'
import type {
  AcpAgentStore,
  CreateAcpAgentInput,
} from '../storage/acp-agent-store'
import {
  type AcpInvocation,
  KNOWN_ACP_CLIS,
  type KnownAcpCli,
} from './known-acp-clis'

/** Bounds on the `--version` / `--help` probes, which must never hang a scan. */
const PROBE_COMMAND_TIMEOUT_MS = 10_000
/**
 * After the timeout kills the command, how long to wait for its output to
 * close. A process it started (node.exe behind a .cmd shim's cmd.exe, a
 * forked daemon) can hold the pipes open forever, and the scan waits on this.
 */
const PROBE_CLOSE_GRACE_MS = 1_000
const PROBE_OUTPUT_LIMIT_BYTES = 256 * 1024
const MAX_VERSION_LENGTH = 120

export interface CommandRunResult {
  ok: boolean
  stdout: string
  stderr: string
}

export type RunCommandFn = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<CommandRunResult>

export interface ScanEnvironment {
  /** Every directory searched, in order. */
  searchPath: string
  /**
   * The PATH a launched agent sees (login shell + inherited). A CLI found here
   * is saved by bare name; one found only in an extra installer directory is
   * saved by absolute path so it still launches.
   */
  launchPath: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
}

export interface DetectedCli {
  kind: string
  name: string
  path: string
  version: string | null
  /** How Roo would run it; null when no ACP mode could be found. */
  launch:
    | { agentType: 'claude' | 'codex' }
    | { agentType: 'custom'; command: string }
    | null
  /** Why `launch` is null. */
  unavailableReason?: string
}

export interface ScanFoundItem {
  kind: string
  name: string
  path: string
  version: string | null
  alreadyConfigured: boolean
  /** The saved agent that already covers this CLI. */
  configuredAgentId?: string
  /** The custom command a new agent would run (custom CLIs only). */
  acpCommand?: string
  /** Set when the CLI was found but cannot be added. */
  unavailableReason?: string
}

export interface ScanAddedItem {
  kind: string
  name: string
  agentId: string
  type: AcpAgentDefinition['type']
}

export interface ScanFailedItem {
  kind: string
  name: string
  error: string
}

export interface ScanResult {
  found: ScanFoundItem[]
  added: ScanAddedItem[]
  failed: ScanFailedItem[]
}

/**
 * Directories CLI installers commonly write to without a guarantee that the
 * shell profile (or only an interactive `.zshrc`, which `-lc` does not read)
 * puts them on PATH.
 */
export function installerDirs(home: string): string[] {
  return [
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
}

/**
 * Re-reads the login-shell PATH (also for the launcher, so a CLI whose
 * installer just edited the profile is found and later launched) and merges it
 * with the inherited PATH.
 */
export async function resolveScanEnvironment(
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    home?: string
  } = {},
): Promise<ScanEnvironment> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const inherited = env.PATH ?? env.Path ?? ''
  if (platform === 'win32') {
    return { searchPath: inherited, launchPath: inherited, platform, env }
  }
  const loginPath = await loadLoginShellPath({ platform, env, refresh: true })
  const launchPath = loginPath ? mergePath(loginPath, inherited) : inherited
  const searchPath = mergePath(
    launchPath,
    installerDirs(options.home ?? homedir()).join(':'),
  )
  return {
    searchPath,
    launchPath,
    platform,
    env: { ...env, PATH: launchPath },
  }
}

function pathEntries(path: string, platform: NodeJS.Platform): string[] {
  const delimiter = platform === 'win32' ? ';' : ':'
  return path.split(delimiter).filter(Boolean)
}

/** First executable named `bin` on `searchPath`, or null. */
export function findExecutable(
  bin: string,
  searchPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const names =
    platform === 'win32'
      ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, bin]
      : [bin]
  for (const entry of pathEntries(searchPath, platform)) {
    for (const name of names) {
      const candidate = join(entry, name)
      try {
        if (!statSync(candidate).isFile()) continue
        if (platform !== 'win32') accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Not here, or not executable; keep looking.
      }
    }
  }
  return null
}

/**
 * How to spawn `file`: a Windows `.cmd`/`.bat` shim needs cmd.exe, and with
 * `shell: true` the command line is `file` and its args joined by spaces,
 * unquoted, so a shim under a folder with a space (`C:\Users\John Smith\...`)
 * ran `C:\Users\John`. The path is quoted for cmd.exe in that case.
 */
export function shimSpawnTarget(
  file: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; shell: boolean } {
  const shell = platform === 'win32' && /\.(cmd|bat)$/i.test(file)
  return { file: shell ? `"${file}"` : file, shell }
}

/** Runs a short-lived probe command with no stdin and bounded output. */
export const runProbeCommand: RunCommandFn = (file, args, env) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let deadline: ReturnType<typeof setTimeout> | undefined
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (deadline) clearTimeout(deadline)
      resolve({ ok, stdout, stderr })
    }
    let child: ReturnType<typeof spawn>
    try {
      const target = shimSpawnTarget(file)
      child = spawn(target.file, args, {
        env,
        cwd: homedir(),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: PROBE_COMMAND_TIMEOUT_MS,
        windowsHide: true,
        shell: target.shell,
      })
    } catch {
      finish(false)
      return
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < PROBE_OUTPUT_LIMIT_BYTES) stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < PROBE_OUTPUT_LIMIT_BYTES) stderr += chunk.toString()
    })
    child.once('error', () => finish(false))
    child.once('close', (code) => finish(code === 0))
    deadline = setTimeout(() => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish(false)
    }, PROBE_COMMAND_TIMEOUT_MS + PROBE_CLOSE_GRACE_MS)
  })

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g

/** First non-empty line of a `--version` run, or null when it said nothing. */
export function parseVersion(result: CommandRunResult): string | null {
  const text = `${result.stdout}\n${result.stderr}`.replace(ANSI_PATTERN, '')
  const line = text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean)
  if (!line) return null
  return line.length > MAX_VERSION_LENGTH
    ? `${line.slice(0, MAX_VERSION_LENGTH)}…`
    : line
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether a CLI's help text advertises this ACP invocation. */
export function helpAdvertises(help: string, invocation: AcpInvocation) {
  const text = help.replace(ANSI_PATTERN, '')
  if (invocation.kind === 'flag') {
    // `--acp` must not match inside `--experimental-acp` or `--acp-port`.
    return new RegExp(
      `(^|[\\s,\\[(])${escapeRegExp(invocation.flag)}(?![\\w-])`,
      'm',
    ).test(text)
  }
  // A subcommand is listed at the start of an indented help line.
  return new RegExp(`^\\s+${escapeRegExp(invocation.name)}(\\s|,|$)`, 'm').test(
    text,
  )
}

function invocationArgs(invocation: AcpInvocation): string {
  return invocation.kind === 'flag' ? invocation.flag : invocation.name
}

function quoteIfNeeded(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value
}

/**
 * Locates every known CLI and works out how Roo would launch it. CLIs are
 * probed concurrently; one that fails `--version` is still reported (with an
 * unknown version) because its binary exists.
 */
export async function detectInstalledClis(
  options: {
    environment?: ScanEnvironment
    runCommand?: RunCommandFn
    catalog?: readonly KnownAcpCli[]
  } = {},
): Promise<DetectedCli[]> {
  const environment = options.environment ?? (await resolveScanEnvironment())
  const run = options.runCommand ?? runProbeCommand
  const catalog = options.catalog ?? KNOWN_ACP_CLIS
  const launchDirs = new Set(
    pathEntries(environment.launchPath, environment.platform),
  )

  const located = catalog.flatMap((cli) => {
    for (const bin of cli.bins) {
      const path = findExecutable(
        bin,
        environment.searchPath,
        environment.platform,
      )
      if (path) return [{ cli, bin, path }]
    }
    return []
  })

  return Promise.all(
    located.map(async ({ cli, bin, path }): Promise<DetectedCli> => {
      const version = parseVersion(
        await run(path, ['--version'], environment.env),
      )
      const base = { kind: cli.kind, name: cli.name, path, version }
      if (cli.launch.type === 'builtin') {
        return { ...base, launch: { agentType: cli.launch.agentType } }
      }
      const help = await run(path, ['--help'], environment.env)
      const helpText = `${help.stdout}\n${help.stderr}`
      const invocation = cli.launch.invocations.find((candidate) =>
        helpAdvertises(helpText, candidate),
      )
      if (!invocation) {
        return {
          ...base,
          launch: null,
          unavailableReason: `\`${bin} --help\` lists no ACP mode`,
        }
      }
      const program = launchDirs.has(dirname(path)) ? bin : quoteIfNeeded(path)
      return {
        ...base,
        launch: {
          agentType: 'custom',
          command: `${program} ${invocationArgs(invocation)}`,
        },
      }
    }),
  )
}

const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/

/** Programs that download and run the package named in their arguments. */
const PACKAGE_RUNNERS = ['npx', 'pnpx', 'bunx', 'uvx']

/** Package managers that do the same through a subcommand. */
const PACKAGE_RUNNER_SUBCOMMANDS = new Map<string, readonly string[]>([
  ['npm', ['exec', 'x']],
  ['pnpm', ['dlx', 'exec']],
  ['yarn', ['dlx', 'exec']],
  ['bun', ['x']],
])

/** Options whose value is the next word, not the program to run. */
const ENV_VALUE_OPTIONS = ['-u', '--unset', '-C', '--chdir', '-P']
const RUNNER_VALUE_OPTIONS = ['-p', '--package', '--from']

function skipOptions(words: string[], valueOptions: readonly string[]) {
  let index = 0
  while (words[index]?.startsWith('-')) {
    index += valueOptions.includes(words[index] ?? '') ? 2 : 1
  }
  return words.slice(index)
}

/**
 * The words of a saved command from the program it really runs, looking through
 * `env` and package runners: `env A=1 npx -y opencode-ai@latest acp` gives
 * `opencode-ai acp`. Empty when the command names no program.
 */
function effectiveCommand(command: string): string[] {
  let words: string[]
  try {
    words = splitCommandLine(command)
  } catch {
    return []
  }
  for (;;) {
    while (ENV_ASSIGNMENT.test(words[0] ?? '')) words = words.slice(1)
    const [program, ...args] = words
    if (!program) return []
    // Saved commands may hold POSIX or Windows paths whatever the host is.
    const name = (program.split(/[\\/]/).pop() ?? program)
      .replace(/\.(exe|cmd|bat)$/i, '')
      .toLowerCase()
    if (name === 'env') {
      words = skipOptions(args, ENV_VALUE_OPTIONS)
      continue
    }
    const viaSubcommand = PACKAGE_RUNNER_SUBCOMMANDS.get(name)?.includes(
      args[0] ?? '',
    )
    if (!viaSubcommand && !PACKAGE_RUNNERS.includes(name)) {
      return [name, ...args]
    }
    const [spec, ...rest] = skipOptions(
      viaSubcommand ? args.slice(1) : args,
      RUNNER_VALUE_OPTIONS,
    )
    // `@scope/name@version` without the version.
    return spec ? [spec.replace(/(.)@[^/]*$/, '$1'), ...rest] : []
  }
}

/**
 * The saved agent that already runs this CLI: a built-in agent of the same
 * type, or a custom agent whose command runs the same binary, its package or
 * its adapter package, or that carries its brand icon.
 */
export function findConfiguredAgent(
  cli: Pick<
    KnownAcpCli,
    'kind' | 'bins' | 'launch' | 'adapterHints' | 'savedAs'
  >,
  agents: readonly AcpAgentDefinition[],
): AcpAgentDefinition | undefined {
  return agents.find((agent) => {
    if (cli.launch.type === 'builtin' && agent.type === cli.launch.agentType) {
      return true
    }
    if (agent.type !== 'custom' || !agent.customConfig) return false
    const { command, icon } = agent.customConfig
    if (icon === cli.kind) return true
    const words = effectiveCommand(command)
    if (cli.bins.includes(words[0] ?? '')) return true
    // Compared word by word, as a name can be two of them (`agent acp`).
    const saved = `${words.join(' ')} `
    if (cli.savedAs?.some((name) => saved.startsWith(`${name} `))) return true
    return (cli.adapterHints ?? []).some((hint) => command.includes(hint))
  })
}

function createInputFor(cli: DetectedCli): CreateAcpAgentInput | null {
  if (!cli.launch) return null
  if (cli.launch.agentType === 'custom') {
    return {
      name: cli.name,
      type: 'custom',
      customConfig: { command: cli.launch.command, icon: cli.kind },
    }
  }
  // Mirrors NewCodingAgentDialog: the adapter's own default model, no effort.
  return { name: cli.name, type: cli.launch.agentType }
}

/**
 * Detects CLIs and creates an agent for each one that is launchable and not
 * yet covered by a saved agent. Never edits or deletes an existing agent; a
 * failed create is reported and the scan carries on.
 */
export async function scanAndAddAgents(options: {
  store: Pick<AcpAgentStore, 'list' | 'create'>
  detect?: () => Promise<DetectedCli[]>
  catalog?: readonly KnownAcpCli[]
}): Promise<ScanResult> {
  const catalog = options.catalog ?? KNOWN_ACP_CLIS
  const detected = await (options.detect ?? (() => detectInstalledClis()))()
  const agents = await options.store.list()
  const found: ScanFoundItem[] = []
  const added: ScanAddedItem[] = []
  const failed: ScanFailedItem[] = []

  for (const cli of detected) {
    const entry = catalog.find((known) => known.kind === cli.kind)
    const configured = entry ? findConfiguredAgent(entry, agents) : undefined
    found.push({
      kind: cli.kind,
      name: cli.name,
      path: cli.path,
      version: cli.version,
      alreadyConfigured: Boolean(configured),
      ...(configured ? { configuredAgentId: configured.id } : {}),
      ...(cli.launch?.agentType === 'custom'
        ? { acpCommand: cli.launch.command }
        : {}),
      ...(cli.unavailableReason
        ? { unavailableReason: cli.unavailableReason }
        : {}),
    })
    if (configured) continue
    const input = createInputFor(cli)
    if (!input) continue
    try {
      const agent = await options.store.create(input)
      // Later catalog entries must see this agent, or two entries mapping to
      // the same CLI would both create one.
      agents.push(agent)
      added.push({
        kind: cli.kind,
        name: agent.name,
        agentId: agent.id,
        type: agent.type,
      })
    } catch (error) {
      failed.push({
        kind: cli.kind,
        name: cli.name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { found, added, failed }
}
