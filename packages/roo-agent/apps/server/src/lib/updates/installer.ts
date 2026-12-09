/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Hands a verified installer to the OS. The server cannot replace the bundle
 * it runs from, so on macOS it writes the install helper and spawns it
 * detached (own session, no inherited stdio) so the helper outlives the
 * server it is about to quit. On Windows the downloaded setup program does
 * the replacing; the server launches it and then shuts itself down.
 */

import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { MACOS_INSTALL_HELPER_SCRIPT } from './macos-install-helper'

export const ROO_BUNDLE_ID = 'com.roo.app'
export const INSTALL_HELPER_NAME = 'roo-install-helper.sh'
export const INSTALL_RESULT_NAME = 'last-install.json'

export class InstallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstallError'
  }
}

/** Spawns a detached child that survives this process exiting. */
export type DetachedSpawner = (
  command: string,
  args: string[],
  env: Record<string, string>,
) => void

export const spawnDetached: DetachedSpawner = (command, args, env) => {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: false,
  })
  child.unref()
}

/** Throws InstallError when the bundle cannot be replaced by this user. */
export async function assertBundleReplaceable(
  bundlePath: string,
): Promise<void> {
  const resolved = resolve(bundlePath)
  if (!resolved.endsWith('.app')) {
    throw new InstallError(`Not an app bundle: ${resolved}`)
  }
  try {
    await access(join(resolved, 'Contents'), constants.F_OK)
  } catch {
    throw new InstallError(`App bundle not found at ${resolved}`)
  }
  try {
    // Moving the bundle aside needs write access to the folder holding it.
    await access(dirname(resolved), constants.W_OK)
  } catch {
    throw new InstallError(
      `No permission to replace ${resolved}; move Roo to a folder you can write to, or install the update manually.`,
    )
  }
}

/** Writes the macOS helper and starts it; returns the helper's log path. */
export async function startMacInstall(options: {
  dmgPath: string
  bundlePath: string
  updatesDir: string
  spawner?: DetachedSpawner
  env?: NodeJS.ProcessEnv
}): Promise<{ logPath: string; resultPath: string }> {
  await assertBundleReplaceable(options.bundlePath)
  const scriptPath = join(options.updatesDir, INSTALL_HELPER_NAME)
  const logPath = join(options.updatesDir, 'install.log')
  const resultPath = join(options.updatesDir, INSTALL_RESULT_NAME)
  await writeFile(scriptPath, MACOS_INSTALL_HELPER_SCRIPT, { mode: 0o700 })
  await chmod(scriptPath, 0o700)

  const parent = options.env ?? process.env
  // A minimal, explicit environment: the helper needs nothing from the server
  // process beyond these, and none of the server's secrets should leak in.
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: parent.HOME ?? '',
    TMPDIR: parent.TMPDIR ?? '/tmp',
    ROO_UPDATE_DMG: options.dmgPath,
    ROO_UPDATE_TARGET: resolve(options.bundlePath),
    ROO_UPDATE_BUNDLE_ID: ROO_BUNDLE_ID,
    ROO_UPDATE_LOG: logPath,
    ROO_UPDATE_RESULT: resultPath,
    ROO_UPDATE_RELAUNCH: '1',
  }
  ;(options.spawner ?? spawnDetached)('/bin/bash', [scriptPath], env)
  return { logPath, resultPath }
}

/** Launches the downloaded Windows setup program. */
export function startWindowsInstall(options: {
  installerPath: string
  spawner?: DetachedSpawner
  env?: NodeJS.ProcessEnv
}): void {
  const env = Object.fromEntries(
    Object.entries(options.env ?? process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
  ;(options.spawner ?? spawnDetached)(options.installerPath, [], env)
}
