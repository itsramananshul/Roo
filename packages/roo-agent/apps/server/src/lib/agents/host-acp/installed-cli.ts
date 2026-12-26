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

import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  findExecutable,
  installerDirs,
  shimSpawnTarget,
} from '../discovery/scan-acp-clis'
import type { InstalledCliSpec } from './config'
import { mergePath, resolveLoginShellPath } from './resolve-login-path'

/** Bounds on the `--version` read, which must never stall a launch. */
const VERSION_COMMAND_TIMEOUT_MS = 5_000
const VERSION_OUTPUT_LIMIT_BYTES = 64 * 1024

export type ReadCliVersionFn = (path: string) => string | null

export interface ResolveInstalledCliInput {
  spec: InstalledCliSpec
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  resolveLoginShellPath?: typeof resolveLoginShellPath
  readVersion?: ReadCliVersionFn
}

// Keyed by path plus the target's size and mtime, so an in-place update of the
// CLI (or a moved symlink) is read again and an unchanged one is not.
// A failed read (a CLI slow to start on a busy machine) is tried again later:
// remembering it for good would keep the adapter on its older CLI until Roo
// restarts.
const versionCache = new Map<string, string>()
const failedReads = new Map<string, number>()
const FAILED_READ_RETRY_MS = 60_000

/** Reset the version cache. Test-only. */
export function resetInstalledCliCache(): void {
  versionCache.clear()
  failedReads.clear()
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

/** Runs `<path> --version` with no stdin and bounded output and time. */
export const readCliVersion: ReadCliVersionFn = (path) => {
  try {
    const target = shimSpawnTarget(path)
    const result = spawnSync(target.file, ['--version'], {
      encoding: 'utf8',
      timeout: VERSION_COMMAND_TIMEOUT_MS,
      maxBuffer: VERSION_OUTPUT_LIMIT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: target.shell,
    })
    if (result.status !== 0) return null
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    return parseCliVersion(text) ? text.trim() : null
  } catch {
    return null
  }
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

function searchPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
  resolveLogin: typeof resolveLoginShellPath,
): string {
  const inherited =
    (platform === 'win32'
      ? env[Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? '']
      : env.PATH) ?? ''
  if (platform === 'win32') return inherited
  const login = resolveLogin({ platform, env })
  const launch = login ? mergePath(login, inherited) : inherited
  return mergePath(launch, installerDirs(home).join(':'))
}

/**
 * Absolute path of the user's CLI when it can replace the adapter's own, or
 * null. A path the environment already names (the user exported it) is left
 * to the adapter, which reads it from the inherited environment.
 */
export function resolveInstalledCli(
  input: ResolveInstalledCliInput,
): string | null {
  const env = input.env ?? process.env
  if (env[input.spec.pathEnv]?.trim()) return null
  const platform = input.platform ?? process.platform
  const path = findExecutable(
    input.spec.bin,
    searchPath(
      env,
      platform,
      input.home ?? homedir(),
      input.resolveLoginShellPath ?? resolveLoginShellPath,
    ),
    platform,
  )
  if (!path) return null

  let key = path
  try {
    const stats = statSync(path)
    key = `${path}:${stats.size}:${stats.mtimeMs}`
  } catch {
    return null
  }
  let version: string | null | undefined
  if (input.readVersion) {
    version = input.readVersion(path)
  } else {
    version = versionCache.get(key)
    const failedAt = failedReads.get(key)
    if (
      version === undefined &&
      (failedAt === undefined || Date.now() - failedAt >= FAILED_READ_RETRY_MS)
    ) {
      version = readCliVersion(path)
      if (version) versionCache.set(key, version)
      else failedReads.set(key, Date.now())
    }
  }
  if (!version || !isAtLeastVersion(version, input.spec.minVersion)) {
    return null
  }
  if (
    input.spec.resolveWindowsShim &&
    platform === 'win32' &&
    /\.(cmd|bat)$/i.test(path)
  ) {
    return resolveWindowsShimTarget(path)
  }
  return path
}
