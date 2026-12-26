/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Hands a built-in adapter the user's own agent CLI when it is new enough.
 *
 * The Claude and Codex adapters each ship a CLI (an npm dependency), so a
 * pinned adapter keeps running that CLI while the user's install moves on. A
 * newer CLI knows models the shipped one rejects (Codex 0.156 refuses a model
 * the installed 0.175 selects in ~/.codex/config.toml). Both adapters accept
 * the path of another CLI in an environment variable; this finds the user's
 * CLI the way the agent scan does (login-shell PATH, inherited PATH, common
 * installer directories), reads its `--version`, and names it only when it is
 * at least the version the adapter ships. Anything else (not found, no
 * readable version, older) leaves the adapter on its own CLI.
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  findExecutable,
  installerDirs,
  shimSpawnTarget,
} from '../discovery/scan-acp-clis'
import type { InstalledCliSpec } from './config'
import { ProgramAnswers, runProgram } from './program-read'
import { mergePath, resolveLoginShellPath } from './resolve-login-path'

/** Bound on the `--version` read, which must never stall a launch. */
const VERSION_COMMAND_TIMEOUT_MS = 5_000

export interface ResolveInstalledCliInput {
  spec: InstalledCliSpec
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  resolveLoginShellPath?: typeof resolveLoginShellPath
}

// Keyed by path plus the target's size and mtime, so an in-place update of the
// CLI (or a moved symlink) is read again and an unchanged one is not.
const versions = new ProgramAnswers()

/** Reset the version cache. Test-only. */
export function resetInstalledCliCache(): void {
  versions.clear()
}

/** `major.minor.patch` of the first version-looking token, or null. */
export function parseCliVersion(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Whether `version` is at least `minimum` (both `x.y.z`, extra text ignored). */
export function isAtLeastVersion(version: string, minimum: string): boolean {
  const have = parseCliVersion(version)
  const need = parseCliVersion(minimum)
  if (!have || !need) return false
  for (let index = 0; index < 3; index++) {
    const left = have[index] as number
    const right = need[index] as number
    if (left !== right) return left > right
  }
  return true
}

/**
 * Runs `<path> --version` with no stdin and bounded output and time. A CLI can
 * be a script (npm's starts with `#!/usr/bin/env node`), so `searchPath` is the
 * PATH it was found on: the server's own may not have what the script needs.
 */
export async function readCliVersion(
  path: string,
  searchPath?: string,
): Promise<string | null> {
  const target = shimSpawnTarget(path)
  const run = await runProgram(target.file, ['--version'], {
    timeoutMs: VERSION_COMMAND_TIMEOUT_MS,
    shell: target.shell,
    path: searchPath,
  })
  const output = `${run.stdout}\n${run.stderr}`
  return run.exitCode === 0 && parseCliVersion(output) ? output.trim() : null
}

/** Script entries the Agent SDK runs with its runtime instead of directly. */
const SDK_SCRIPT_ENTRY = /\.(js|mjs)$/i

/**
 * The file a Windows npm `.cmd` shim runs, or null when it cannot be read.
 *
 * npm's shim ends in `"%_prog%" "%dp0%\node_modules\<pkg>\cli.js" %*` for
 * a script, or `"%dp0%\node_modules\<pkg>\bin\claude.exe" %*` for a
 * native binary (older shims spell the folder `%~dp0`). Only a `.js`/`.mjs`
 * or a non-Node `.exe` that exists is returned: those are what the Agent SDK
 * can spawn without a shell.
 */
export function resolveWindowsShimTarget(shim: string): string | null {
  let text: string
  try {
    text = readFileSync(shim, 'utf8')
  } catch {
    return null
  }
  const quoted = [...text.matchAll(/"%~?dp0%?\\([^"%]+)"/gi)]
  for (let index = quoted.length - 1; index >= 0; index--) {
    const relative = quoted[index]?.[1] ?? ''
    const isEntry =
      SDK_SCRIPT_ENTRY.test(relative) ||
      (/\.exe$/i.test(relative) && !/(^|\\)node\.exe$/i.test(relative))
    if (!isEntry) continue
    const target = join(dirname(shim), ...relative.split('\\').filter(Boolean))
    try {
      if (statSync(target).isFile()) return target
    } catch {
      // A stale shim; try the next path or give up.
    }
  }
  return null
}

/**
 * The PATH the user's CLI is looked up on, and has to run with: login shell,
 * inherited, then installer directories. Undefined on Windows, where the
 * inherited PATH is all there is.
 */
export function installedCliSearchPath(
  input: Omit<ResolveInstalledCliInput, 'spec'>,
): string | undefined {
  const platform = input.platform ?? process.platform
  if (platform === 'win32') return undefined
  const inherited = (input.env ?? process.env).PATH ?? ''
  const login = (input.resolveLoginShellPath ?? resolveLoginShellPath)({
    platform,
  })
  const launch = login ? mergePath(login, inherited) : inherited
  return mergePath(launch, installerDirs(input.home ?? homedir()).join(':'))
}

function windowsPath(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path')
  return (key && env[key]) || ''
}

/** The user's CLI, unless the environment already names one, or null. */
function locateCli(
  input: ResolveInstalledCliInput,
): { path: string; versionKey: string; searchPath?: string } | null {
  const env = input.env ?? process.env
  if (env[input.spec.pathEnv]?.trim()) return null
  const platform = input.platform ?? process.platform
  const searchPath = installedCliSearchPath(input)
  const path = findExecutable(
    input.spec.bin,
    searchPath ?? windowsPath(env),
    platform,
  )
  if (!path) return null
  try {
    const stats = statSync(path)
    return {
      path,
      versionKey: `${path}:${stats.size}:${stats.mtimeMs}`,
      searchPath,
    }
  } catch {
    return null
  }
}

/** Reads the version of the user's CLI, for `resolveInstalledCli` to use. */
export async function loadInstalledCliVersion(
  input: ResolveInstalledCliInput,
  readVersion = readCliVersion,
): Promise<void> {
  const cli = locateCli(input)
  if (!cli) return
  await versions.load(cli.versionKey, () =>
    readVersion(cli.path, cli.searchPath),
  )
}

/**
 * Absolute path of the user's CLI when it can replace the adapter's own, or
 * null, also when its version has not been read (`loadInstalledCliVersion`).
 * A path the environment already names (the user exported it) is left to the
 * adapter, which reads it from the inherited environment.
 */
export function resolveInstalledCli(
  input: ResolveInstalledCliInput,
): string | null {
  const cli = locateCli(input)
  if (!cli) return null
  const version = versions.get(cli.versionKey)
  if (!version || !isAtLeastVersion(version, input.spec.minVersion)) {
    return null
  }
  if (
    input.spec.resolveWindowsShim &&
    (input.platform ?? process.platform) === 'win32' &&
    /\.(cmd|bat)$/i.test(cli.path)
  ) {
    return resolveWindowsShimTarget(cli.path)
  }
  return cli.path
}
