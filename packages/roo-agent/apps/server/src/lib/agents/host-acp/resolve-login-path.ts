/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { ProgramAnswers, runProgram } from './program-read'

export interface LoadLoginShellPathOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Ask the shell again even when its PATH is already known. */
  refresh?: boolean
  run?: typeof runProgram
}

const MARK = '__ROO_PATH__'
const SHELL_TIMEOUT_MS = 5_000
const LOGIN_PATH = 'login-path'

const answers = new ProgramAnswers()

/**
 * The PATH from the user's login shell, as last read by `loadLoginShellPath`.
 *
 * A GUI-launched server (double-clicked app, esp. on macOS) inherits a minimal
 * PATH that omits shell-profile additions (homebrew, nvm/fnm, ~/.local/bin), so
 * a custom agent's binary may be unfindable even though it works in a terminal.
 * Windows inherits the full registry PATH already, so there is nothing to
 * resolve there.
 *
 * Returns undefined when unavailable (Windows, not read yet, or the shell
 * failed); callers fall back to the inherited PATH.
 */
export function resolveLoginShellPath(
  options: { platform?: NodeJS.Platform } = {},
): string | undefined {
  if ((options.platform ?? process.platform) === 'win32') return undefined
  return answers.get(LOGIN_PATH)
}

/** Asks the login shell for its PATH, once unless that fails. */
export async function loadLoginShellPath(
  options: LoadLoginShellPathOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return undefined
  const read = () => readLoginShellPath(options)
  await (options.refresh
    ? answers.reload(LOGIN_PATH, read)
    : answers.load(LOGIN_PATH, read))
  return resolveLoginShellPath({ platform })
}

/** Reset the module cache. Test-only. */
export function resetLoginShellPathCache(): void {
  answers.clear()
}

async function readLoginShellPath(
  options: LoadLoginShellPathOptions,
): Promise<string | null> {
  const shell = options.env?.SHELL ?? process.env.SHELL ?? '/bin/bash'
  // Interactive as well, like a new terminal window: nvm, fnm and others add
  // their folder to .zshrc or .bashrc, which `-lc` does not read. Such a file
  // may expect a real terminal and hang or leave, so then ask without it.
  for (const flags of ['-lic', '-lc']) {
    const { stdout } = await (options.run ?? runProgram)(
      shell,
      [flags, `printf '${MARK}%s${MARK}' "$PATH"`],
      { timeoutMs: SHELL_TIMEOUT_MS },
    )
    // A profile may print its own text (a greeting, a version notice) around
    // the PATH; only what is between the marks counts. With `set -x` it prints
    // this command, marks included, on stderr.
    const path = stdout.split(MARK)[1]?.trim()
    if (path) return path
  }
  return null
}

/** Prepend the login-shell PATH to the inherited PATH, de-duplicated. */
export function mergePath(loginPath: string, inheritedPath: string): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const entry of `${loginPath}:${inheritedPath}`.split(':')) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    merged.push(entry)
  }
  return merged.join(':')
}
