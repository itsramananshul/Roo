/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Hands a verified installer to the OS. The server cannot replace the bundle
 * it runs from, so on macOS it writes the install helper and spawns it
 * detached (own session, no inherited stdio) so the helper outlives the
 * server it is about to quit. On Windows the helper is a PowerShell script
 * (windows-install-helper.ts) that closes Roo, runs the downloaded setup
 * program silently over the install folder (/CURRENTUSER for a per-user
 * install, /ALLUSERS elevated via UAC for an install under Program Files) and
 * relaunches Roo.
 */

import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { access, chmod, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { MAC_EXTENSION_ORIGIN } from '../../api/utils/cors'
import { logger } from '../logger'
import { MACOS_INSTALL_HELPER_SCRIPT } from './macos-install-helper'
import { WINDOWS_INSTALL_HELPER_SCRIPT } from './windows-install-helper'

export const ROO_BUNDLE_ID = 'com.roo.app'
export const INSTALL_HELPER_NAME = 'roo-install-helper.sh'
export const WINDOWS_INSTALL_HELPER_NAME = 'roo-install-helper.ps1'
/** The launcher at the top of a Windows install (packaging/windows). */
export const WINDOWS_LAUNCHER_NAME = 'Roo.exe'
export const INSTALL_RESULT_NAME = 'last-install.json'

/**
 * The helper has Roo's server quit the browser (POST /updates/quit). A secret
 * that is new for each install shows that the request comes from the helper.
 * The file holds the request's headers, so that the secret is never on a
 * command line; only this user can read it, and the helper deletes it once it
 * has asked.
 */
export const QUIT_HEADERS_NAME = 'quit-headers'
export const QUIT_SECRET_HEADER = 'X-Roo-Quit-Secret'
const quitHeaders = (secret: string) =>
  `Origin: ${MAC_EXTENSION_ORIGIN}\n${QUIT_SECRET_HEADER}: ${secret}\n`

export async function isQuitSecret(
  updatesDir: string,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret) return false
  const path = join(updatesDir, QUIT_HEADERS_NAME)
  const expected = await readFile(path).catch(() => null)
  const given = Buffer.from(quitHeaders(secret))
  return expected?.length === given.length && timingSafeEqual(expected, given)
}

/** Replaces the file in one step, so nobody ever reads half of it. */
async function writePrivateFile(path: string, text: string, mode: number) {
  const freshPath = `${path}.${process.pid}`
  await writeFile(freshPath, text, { mode })
  await chmod(freshPath, mode)
  await rename(freshPath, path)
}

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

/**
 * A spawn that fails (missing bash or PowerShell, a bad path) reports it as
 * an 'error' event; with no listener Node throws it and the server crashes.
 */
export function logSpawnError(child: { once: ChildProcess['once'] }): void {
  child.once('error', (error) => {
    logger.error('Update install helper failed to start', {
      error: error instanceof Error ? error.message : String(error),
    })
  })
}

export const spawnDetached: DetachedSpawner = (command, args, env) => {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: false,
  })
  logSpawnError(child)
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
  // Only the backup is left when an update was cut off; the helper repairs it.
  if (
    !existsSync(join(resolved, 'Contents')) &&
    !existsSync(join(`${resolved}.previous`, 'Contents'))
  ) {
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
  version?: string
  spawner?: DetachedSpawner
  env?: NodeJS.ProcessEnv
}): Promise<{ logPath: string; resultPath: string }> {
  await assertBundleReplaceable(options.bundlePath)
  const scriptPath = join(options.updatesDir, INSTALL_HELPER_NAME)
  const logPath = join(options.updatesDir, 'install.log')
  const resultPath = join(options.updatesDir, INSTALL_RESULT_NAME)
  // A new file each time: a helper that is still running reads on in its own.
  await writePrivateFile(scriptPath, MACOS_INSTALL_HELPER_SCRIPT, 0o700)
  await writePrivateFile(
    join(options.updatesDir, QUIT_HEADERS_NAME),
    quitHeaders(randomBytes(32).toString('hex')),
    0o600,
  )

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
    ...(options.version ? { ROO_UPDATE_VERSION: options.version } : {}),
  }
  ;(options.spawner ?? spawnDetached)('/bin/bash', [scriptPath], env)
  return { logPath, resultPath }
}

/**
 * Starts the Windows relay PowerShell hidden, as an ordinary child.
 *
 * Not `detached`: on Windows that adds DETACHED_PROCESS, so PowerShell starts
 * with no console at all and exits before running its command (0.0.182's
 * updater stopped there and Roo never closed). The relay doesn't need to
 * outlive the server anyway: it only Start-Processes the real helper, which
 * is then outside the server's process tree, and exits.
 */
export const spawnHiddenRelay: DetachedSpawner = (command, args, env) => {
  const child = spawn(command, args, {
    detached: false,
    stdio: 'ignore',
    env,
    windowsHide: true,
  })
  logSpawnError(child)
  child.unref()
}

/**
 * Windows environment variables that hold Program Files folders. An install
 * under one of them was made "for all users" (packaging/windows/roo.iss):
 * updating it needs administrator rights.
 */
const WINDOWS_PROGRAM_FILES_KEYS = [
  'ProgramFiles',
  'ProgramW6432',
  'ProgramFiles(x86)',
]

function normalizeWindowsPath(path: string): string {
  return path.trim().replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
}

/**
 * True when the Windows install folder is inside a Program Files folder.
 * The in-app updater then passes /ALLUSERS and runs the setup program
 * elevated (runas); per-user installs stay unelevated.
 */
export function isProgramFilesInstallDir(
  installDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const target = normalizeWindowsPath(installDir)
  if (!target) return false
  const byLower = new Map<string, string>()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') byLower.set(key.toLowerCase(), value)
  }
  for (const key of WINDOWS_PROGRAM_FILES_KEYS) {
    const value = byLower.get(key.toLowerCase())
    if (!value) continue
    const root = normalizeWindowsPath(value)
    if (!root) continue
    if (target === root || target.startsWith(`${root}\\`)) return true
  }
  return false
}

/** Roo's uninstall entry (the AppId in packaging/windows/roo.iss). */
const WINDOWS_UNINSTALL_KEY =
  'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{6C1D0F5E-8A3B-4E7A-9D2F-3B7C1A5E9F42}_is1'

export type RegistryKeyExists = (key: string) => Promise<boolean>

const registryKeyExists: RegistryKeyExists = (key) =>
  new Promise((resolveExists) => {
    execFile(
      'reg',
      ['query', key, '/ve', '/reg:64'],
      { windowsHide: true },
      () => undefined,
    )
      .once('error', () => resolveExists(false))
      .once('exit', (code) => resolveExists(code === 0))
  })

/**
 * True when Roo is registered for all users only. Such an install can sit
 * outside Program Files (a folder chosen in Setup), and Setup refuses to
 * update it with /CURRENTUSER: this is the same rule as roo.iss's
 * InitializeSetup.
 */
export async function isRegisteredForAllUsersOnly(
  keyExists: RegistryKeyExists = registryKeyExists,
): Promise<boolean> {
  return (
    (await keyExists(`HKLM\\${WINDOWS_UNINSTALL_KEY}`)) &&
    !(await keyExists(`HKCU\\${WINDOWS_UNINSTALL_KEY}`))
  )
}

/**
 * The folder Roo is installed in on Windows (it holds Roo.exe, the launcher),
 * or null when this server is not running from an installed Roo.
 * ROO_APP_INSTALL_DIR overrides it; otherwise it is two levels above the
 * server's resources folder (<install>\server\resources).
 */
export function detectWindowsInstallDir(options: {
  resourcesDir?: string
  env?: NodeJS.ProcessEnv
}): string | null {
  const override = options.env?.ROO_APP_INSTALL_DIR?.trim()
  const candidate = override
    ? resolve(override)
    : options.resourcesDir
      ? resolve(options.resourcesDir, '..', '..')
      : null
  if (!candidate) return null
  return existsSync(join(candidate, WINDOWS_LAUNCHER_NAME)) ? candidate : null
}

/**
 * Standard Windows variables the helper, the setup program and the relaunched
 * Roo need. The rest of the server's environment (the launcher's ROO_* and
 * NODE_ENV settings, any secrets) stays out; the relaunched launcher sets its
 * own again. PATH is kept so the relaunched Roo still finds node/npx for the
 * ACP agents.
 */
const WINDOWS_ENV_KEYS = [
  'ALLUSERSPROFILE',
  'APPDATA',
  'COMPUTERNAME',
  'ComSpec',
  'CommonProgramFiles',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'PSModulePath',
  'PUBLIC',
  'SystemDrive',
  'SystemRoot',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'windir',
]

/** Windows environment names are case-insensitive; a plain object is not. */
function pickEnv(source: NodeJS.ProcessEnv, keys: string[]) {
  const byLower = new Map<string, string>()
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') byLower.set(key.toLowerCase(), value)
  }
  const picked: Record<string, string> = {}
  for (const key of keys) {
    const value = byLower.get(key.toLowerCase())
    if (value !== undefined) picked[key] = value
  }
  return picked
}

/**
 * Writes the Windows helper and starts it hidden; returns its log path.
 *
 * The launcher stops the server with a process-tree kill once the browser
 * closes, and the helper is what closes the browser. So the helper must not be
 * in the server's process tree: the server starts a short-lived PowerShell
 * that starts the real helper with Start-Process and exits at once, leaving
 * the helper parentless.
 */
export async function startWindowsInstall(options: {
  installerPath: string
  installDir: string
  updatesDir: string
  version?: string
  spawner?: DetachedSpawner
  env?: NodeJS.ProcessEnv
  keyExists?: RegistryKeyExists
}): Promise<{ logPath: string; resultPath: string }> {
  const installDir = resolve(options.installDir)
  try {
    await access(join(installDir, WINDOWS_LAUNCHER_NAME), constants.F_OK)
  } catch {
    throw new InstallError(`Roo is not installed at ${installDir}`)
  }
  const env = options.env ?? process.env
  const allUsers =
    isProgramFilesInstallDir(installDir, env) ||
    (await isRegisteredForAllUsersOnly(options.keyExists))
  // An all-users install under Program Files is normally not writable by the
  // running user: the helper launches the setup program elevated instead.
  if (!allUsers) {
    try {
      await access(installDir, constants.W_OK)
    } catch {
      throw new InstallError(
        `No permission to update ${installDir}. Download the new installer from the release page and run it as administrator.`,
      )
    }
  }
  const scriptPath = join(options.updatesDir, WINDOWS_INSTALL_HELPER_NAME)
  const logPath = join(options.updatesDir, 'install.log')
  const resultPath = join(options.updatesDir, INSTALL_RESULT_NAME)
  await writeFile(scriptPath, WINDOWS_INSTALL_HELPER_SCRIPT)

  const helperEnv: Record<string, string> = {
    ...pickEnv(env, WINDOWS_ENV_KEYS),
    ROO_UPDATE_HELPER: scriptPath,
    ROO_UPDATE_INSTALLER: options.installerPath,
    ROO_UPDATE_TARGET: installDir,
    ROO_UPDATE_LOG: logPath,
    ROO_UPDATE_RESULT: resultPath,
    ROO_UPDATE_RELAUNCH: '1',
  }
  if (allUsers) helperEnv.ROO_UPDATE_ALLUSERS = '1'
  if (options.version) helperEnv.ROO_UPDATE_VERSION = options.version
  const systemRoot = helperEnv.SystemRoot ?? 'C:\\Windows'
  const powershell = join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  // Paths travel through the environment, so nothing here needs quoting.
  const relay =
    `Start-Process -FilePath '${powershell.replaceAll("'", "''")}' -WindowStyle Hidden ` +
    `-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',('"' + $env:ROO_UPDATE_HELPER + '"')`
  ;(options.spawner ?? spawnHiddenRelay)(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-Command',
      relay,
    ],
    helperEnv,
  )
  return { logPath, resultPath }
}
