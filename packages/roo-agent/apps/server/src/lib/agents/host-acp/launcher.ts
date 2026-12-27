/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AcpAgentType } from '@roo/shared/schemas/agent'
import { expandHome } from '../../expand-home'
import { resolveBundledBun, withBundledBunAcpAdapterEnv } from './bundled-bun'
import { withBundledNativeBinaryPath } from './bundled-native-binary'
import { HOST_ACP_ADAPTER_CONFIG, type HostAcpAdapter } from './config'
import {
  installedCliSearchPath,
  loadInstalledCliVersion,
  resolveInstalledCli,
} from './installed-cli'
import { splitCommandLine } from './parse-command'
import {
  loadLoginShellPath,
  mergePath,
  resolveLoginShellPath,
} from './resolve-login-path'

export type AcpLauncherSource =
  | 'bundled-bun'
  | 'host-bun'
  | 'host-npx-fallback'
  | 'custom'

export interface AcpLauncherResolution {
  argv: string[]
  source: AcpLauncherSource
  /**
   * Values to start `argv` with, on top of the inherited environment. A custom
   * agent's env can hold keys, and a command line can be read by other
   * programs and is saved with the session, so they never go into `argv`.
   */
  env?: Record<string, string>
}

/**
 * Carries a custom agent's env to the Windows launcher as one variable. The
 * launcher itself then runs with a normal environment (a custom NODE_OPTIONS
 * or PATH is meant for the agent), and removes it before starting the agent.
 */
const SPAWN_ENV_VARIABLE = 'ROO_AGENT_SPAWN_ENV'

export interface ResolveAcpSpawnCommandInput {
  agentType: AcpAgentType
  /**
   * Full command line for `type: 'custom'` agents. Shell-split into argv and run
   * as given (no bundled-bun package wrapping).
   */
  customCommand?: string
  rooDir?: string | null
  env?: NodeJS.ProcessEnv
  resourcesDir?: string | null
  platform?: NodeJS.Platform
  spawnEnv?: Readonly<Record<string, string>>
  resolveBundledBun?: typeof resolveBundledBun
  resolveHostBun?: typeof findHostBun
  resolveLoginShellPath?: typeof resolveLoginShellPath
  /**
   * Finds the user's own agent CLI for a built-in adapter (installed-cli.ts).
   * Injected in tests; null keeps the CLI the adapter ships.
   */
  resolveInstalledCli?: (adapter: HostAcpAdapter) => string | null
}

/**
 * Asks the user's login shell and agent CLI what `resolveAcpSpawnCommand`
 * needs to know. Await it first; without it the command falls back to the
 * inherited PATH and the CLI the adapter ships.
 */
export async function prepareAcpSpawnCommand(
  input: Pick<ResolveAcpSpawnCommandInput, 'agentType' | 'platform'>,
): Promise<void> {
  const { agentType, platform } = input
  await loadLoginShellPath({ platform })
  if (agentType === 'custom') return
  await loadInstalledCliVersion({
    spec: HOST_ACP_ADAPTER_CONFIG[agentType].installedCli,
    platform,
  })
}

export function resolveAcpSpawnCommand(
  input: ResolveAcpSpawnCommandInput,
): AcpLauncherResolution {
  const platform = input.platform ?? process.platform

  if (input.agentType === 'custom' || input.customCommand !== undefined) {
    return resolveCustomSpawnCommand(input, platform)
  }

  const adapter = input.agentType as HostAcpAdapter
  const config = HOST_ACP_ADAPTER_CONFIG[adapter]
  // The adapter runs the user's own CLI when it is at least as new as the one
  // it ships; the caller's environment still wins.
  const installedCli = (
    input.resolveInstalledCli ??
    ((target: HostAcpAdapter) =>
      resolveInstalledCli({
        spec: HOST_ACP_ADAPTER_CONFIG[target].installedCli,
        env: input.env,
        platform,
      }))
  )(adapter)
  const spawnEnv: Record<string, string> = {
    ...(installedCli ? { [config.installedCli.pathEnv]: installedCli } : {}),
    ...input.spawnEnv,
  }

  const resolve = input.resolveBundledBun ?? resolveBundledBun
  const bunPath = resolve({
    resourcesDir: input.resourcesDir,
    platform,
  })
  if (bunPath) {
    return {
      argv: withSpawnEnvironment(
        [
          bunPath,
          'x',
          '--bun',
          '--silent',
          '--package',
          config.acpPackageSpec,
          config.acpBin,
        ],
        {
          ...withBundledNativeBinaryPath({
            resourcesDir: input.resourcesDir,
            env: withBundledBunAcpAdapterEnv({
              bunPath,
              rooDir: input.rooDir,
              env: input.env,
              // The user's CLI can be a script that needs programs from
              // their PATH, which an app started from Finder does not have.
              searchPath: installedCli
                ? installedCliSearchPath({
                    env: input.env,
                    platform,
                    resolveLoginShellPath: input.resolveLoginShellPath,
                  })
                : undefined,
              platform,
            }),
            platform,
          }),
          ...spawnEnv,
        },
        platform,
        bunPath,
      ),
      source: 'bundled-bun',
    }
  }

  // Without a bundled Bun the adapter needs a Bun or npx from the host. A
  // GUI-launched server inherits a minimal PATH (/usr/bin:/bin:...) that has
  // neither, so look on the login-shell PATH as well, as custom agents do, and
  // hand the merged PATH to the adapter so it finds node and the agent's CLI.
  const callerEnv = input.env ?? process.env
  const loginPath = (input.resolveLoginShellPath ?? resolveLoginShellPath)({
    platform,
  })
  const mergedPath = loginPath
    ? mergePath(
        loginPath,
        pathValue(inheritedPath(callerEnv, platform), platform) ?? '',
      )
    : undefined
  const lookupEnv = mergedPath ? { ...callerEnv, PATH: mergedPath } : callerEnv
  const loginSpawnEnv: Record<string, string> = mergedPath
    ? { PATH: mergedPath }
    : {}

  // A Bun on the host PATH launches the adapter package from its own cache in
  // well under a second, where npx re-resolves the package every spawn. Same
  // invocation the bundled path uses, so behavior does not change with it.
  const hostBun = (input.resolveHostBun ?? findHostBun)(lookupEnv, platform)
  if (hostBun) {
    return {
      argv: withSpawnEnvironment(
        [
          hostBun,
          'x',
          '--bun',
          '--silent',
          '--package',
          config.acpPackageSpec,
          config.acpBin,
        ],
        { ...loginSpawnEnv, ...spawnEnv },
        platform,
        hostBun,
      ),
      source: 'host-bun',
    }
  }

  const hostPath = inheritedPath(lookupEnv, platform)
  const hostEnv = withBundledNativeBinaryPath({
    resourcesDir: input.resourcesDir,
    env: hostPath,
    platform,
  })
  const bundledNativePathAdded =
    pathValue(hostEnv, platform) !== pathValue(hostPath, platform)
  const npxSpawnEnv = {
    ...loginSpawnEnv,
    ...(bundledNativePathAdded ? hostEnv : {}),
    ...spawnEnv,
  }
  const hostArgv =
    platform === 'win32'
      ? windowsNpxArgv([...config.acpArgv], input.env ?? process.env)
      : [...config.acpArgv]

  return {
    argv: withSpawnEnvironment(
      hostArgv,
      npxSpawnEnv,
      platform,
      'node',
      platform === 'win32',
    ),
    source: 'host-npx-fallback',
  }
}

function resolveCustomSpawnCommand(
  input: ResolveAcpSpawnCommandInput,
  platform: NodeJS.Platform,
): AcpLauncherResolution {
  const command = input.customCommand?.trim()
  if (!command) {
    throw new Error('Custom ACP agent is missing a launch command')
  }
  const [program, ...args] = splitCommandLine(command)
  if (program === undefined) {
    throw new Error('Custom ACP agent command is empty')
  }
  // No shell runs the command, so `~` is expanded here. Only for the program:
  // an argument may mean another computer's home, as in `ssh host ~/agent`.
  const argv = [expandHome(program), ...args]
  // Run the user's command as given; the child inherits process.env, and the
  // custom env is returned beside the argv.
  const baseArgv =
    platform === 'win32' ? windowsNpxArgv(argv, input.env ?? process.env) : argv
  const spawnEnv = { ...input.spawnEnv }
  // On macOS/Linux, prepend the user's login-shell PATH so a GUI-launched
  // server finds binaries installed via the shell profile (homebrew, nvm, ...).
  // A PATH in the agent's own env goes before both, so its folders win.
  const loginPath = (input.resolveLoginShellPath ?? resolveLoginShellPath)({
    platform,
  })
  if (loginPath) {
    const inherited =
      pathValue(inheritedPath(input.env ?? process.env, platform), platform) ??
      ''
    spawnEnv.PATH = mergePath(
      spawnEnv.PATH ?? '',
      mergePath(loginPath, inherited),
    )
  }
  // On Windows the command always goes through the --eval environment
  // launcher. Roo's own Bun runs it when Roo ships one, so a native agent
  // (goose, opencode) does not also need Node.js installed.
  const environmentRunner =
    platform === 'win32'
      ? ((input.resolveBundledBun ?? resolveBundledBun)({
          resourcesDir: input.resourcesDir,
          platform,
        }) ?? 'node')
      : 'node'
  const hasEnv = Object.keys(spawnEnv).length > 0
  if (platform !== 'win32') {
    return {
      // `env` resolves the command on the PATH given here.
      argv: hasEnv ? ['/usr/bin/env', ...envOperands(baseArgv)] : baseArgv,
      source: 'custom',
      ...(hasEnv ? { env: spawnEnv } : {}),
    }
  }
  return {
    argv: withSpawnEnvironment(baseArgv, {}, platform, environmentRunner, true),
    source: 'custom',
    ...(hasEnv
      ? { env: { [SPAWN_ENV_VARIABLE]: JSON.stringify(spawnEnv) } }
      : {}),
  }
}

/**
 * Adds variables to the `env` of a resolved command, for one of its starts.
 * On Windows they go where the environment launcher looks, which wins over
 * the process's own.
 */
export function addSpawnEnv(
  env: Record<string, string> = {},
  added: Record<string, string>,
): Record<string, string> {
  const wrapped = env[SPAWN_ENV_VARIABLE]
  if (wrapped === undefined) return { ...env, ...added }
  const inner = { ...JSON.parse(wrapped), ...added }
  return { ...env, [SPAWN_ENV_VARIABLE]: JSON.stringify(inner) }
}

function inheritedPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const key =
    platform === 'win32'
      ? (Object.keys(env).find((name) => name.toLowerCase() === 'path') ??
        'Path')
      : 'PATH'
  return env[key] ? { [key]: env[key] } : {}
}

/**
 * Finds a Bun executable on the inherited PATH. It only launches the adapter
 * package through `bun x`, the same command the bundled path runs; without one
 * the caller keeps the npx fallback.
 */
function findHostBun(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const path = Object.values(inheritedPath(env, platform))[0]
  if (!path) return null
  const names = platform === 'win32' ? ['bun.exe', 'bun'] : ['bun']
  const delimiter = platform === 'win32' ? ';' : ':'

  for (const entry of path.split(delimiter)) {
    if (!entry) continue
    for (const name of names) {
      const candidate = join(entry, name)
      try {
        if (!statSync(candidate).isFile()) continue
        if (platform !== 'win32') accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Not a usable executable in this directory; keep looking.
      }
    }
  }
  return null
}

function pathValue(
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const key =
    platform === 'win32'
      ? Object.keys(env).find((name) => name.toLowerCase() === 'path')
      : 'PATH'
  return key ? env[key] : undefined
}

const ENVIRONMENT_LAUNCHER_SOURCE = [
  "const { spawn } = require('node:child_process')",
  "const payload = JSON.parse(Buffer.from(process.argv[1], 'base64url').toString('utf8'))",
  `const env = { ...process.env, ...payload.env, ...JSON.parse(process.env.${SPAWN_ENV_VARIABLE} || '{}') }`,
  `delete env.${SPAWN_ENV_VARIABLE}`,
  "const child = spawn(payload.argv[0], payload.argv.slice(1), { env, stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: payload.windowsVerbatimArguments === true })",
  "child.once('error', error => { console.error(error); process.exit(1) })",
  "child.once('exit', code => process.exit(code ?? 1))",
  "for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))",
].join(';')

/** A leading `NAME=value` word. A path such as `/my=dir/agent` is not one. */
const ENV_ASSIGNMENT = /^[^/=]+=/

/**
 * `argv` as `env` must get it. `env` takes every leading word with a "=" for a
 * value to set, a program path too, and prints the whole environment when no
 * program is left. `nice -n 0` changes nothing, runs its first word whatever
 * it holds, and exits like `env` when that program cannot be started.
 */
function envOperands(argv: string[]): string[] {
  const first = argv.findIndex((word) => !ENV_ASSIGNMENT.test(word))
  const program = first === -1 ? argv.length - 1 : first
  if (!argv[program]?.includes('=')) return argv
  return [
    ...argv.slice(0, program),
    '/usr/bin/nice',
    '-n',
    '0',
    ...argv.slice(program),
  ]
}

function withSpawnEnvironment(
  argv: string[],
  env: Record<string, string>,
  platform: NodeJS.Platform,
  environmentRunner: string,
  windowsVerbatimArguments = false,
): string[] {
  const entries = Object.entries(env).sort(([left], [right]) =>
    left.localeCompare(right),
  )
  if (entries.length === 0 && !windowsVerbatimArguments && platform !== 'win32')
    return argv
  if (platform !== 'win32') {
    return [
      'env',
      ...entries.map(([key, value]) => `${key}=${value}`),
      ...envOperands(argv),
    ]
  }
  const payload = Buffer.from(
    JSON.stringify({ argv, env, windowsVerbatimArguments }),
  ).toString('base64url')
  return [environmentRunner, '--eval', ENVIRONMENT_LAUNCHER_SOURCE, payload]
}

const WINDOWS_CMD_META_CHARACTERS = /([()\][%!^"`<>&|;, *?])/gu
const WINDOWS_CMD_BACKSLASH_QUOTE = /(?=(\\+?)?)\1"/gu
const WINDOWS_CMD_TRAILING_BACKSLASH = /(?=(\\+?)?)\1$/gu

function windowsNpxArgv(argv: string[], env: NodeJS.ProcessEnv): string[] {
  const [command, ...args] = argv
  if (!command) return argv
  const shellCommand = [
    command.replace(WINDOWS_CMD_META_CHARACTERS, '^$1'),
    ...args.map((argument) =>
      `"${argument
        .replace(WINDOWS_CMD_BACKSLASH_QUOTE, '$1$1\\"')
        .replace(WINDOWS_CMD_TRAILING_BACKSLASH, '$1$1')}"`.replace(
        WINDOWS_CMD_META_CHARACTERS,
        '^$1',
      ),
    ),
  ].join(' ')
  const comSpecKey = Object.keys(env).find(
    (key) => key.toLowerCase() === 'comspec',
  )
  return [
    (comSpecKey ? env[comSpecKey] : undefined) ?? 'cmd.exe',
    '/d',
    '/s',
    '/c',
    `"${shellCommand}"`,
  ]
}
