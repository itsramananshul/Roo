/**
 * Runs the real Windows install helper against a fake install folder in a
 * temp dir. The setup program is replaced by a recording script
 * (ROO_UPDATE_RUNNER), so nothing is installed, and relaunch is off. Nothing
 * here points at %LOCALAPPDATA%\Roo or the real install folder. Windows only.
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WINDOWS_INSTALL_HELPER_SCRIPT } from '../../../src/lib/updates/windows-install-helper'

const isWindows = process.platform === 'win32'
const root = mkdtempSync(join(tmpdir(), 'roo-win-helper-'))
const scriptPath = join(root, 'roo-install-helper.ps1')
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
// Stands in for the setup program: any signed system exe has a product name.
const SYSTEM_PRODUCT = 'Microsoft® Windows® Operating System'
const started: ChildProcess[] = []

afterAll(() => {
  for (const child of started) child.kill()
  rmSync(root, { recursive: true, force: true })
})

function setup(name: string, runnerExitCode = 0) {
  const dir = join(root, name)
  const target = join(dir, 'Roo')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'Roo.exe'), '')
  const installer = join(dir, 'Roo-9.9.9-x64-setup.exe')
  copyFileSync(join(system32, 'whoami.exe'), installer)
  const argsFile = join(dir, 'args.txt')
  const runner = join(dir, 'runner.cmd')
  writeFileSync(
    runner,
    `@echo off\r\necho %*> "${argsFile}"\r\nexit /b ${runnerExitCode}\r\n`,
  )
  return {
    dir,
    target,
    installer,
    argsFile,
    runner,
    resultFile: join(dir, 'last-install.json'),
  }
}

function helperEnv(
  paths: ReturnType<typeof setup>,
  extra: Record<string, string> = {},
) {
  return {
    ...process.env,
    ROO_UPDATE_INSTALLER: paths.installer,
    ROO_UPDATE_TARGET: paths.target,
    ROO_UPDATE_LOG: join(paths.dir, 'install.log'),
    ROO_UPDATE_RESULT: paths.resultFile,
    ROO_UPDATE_RELAUNCH: '0',
    ROO_UPDATE_QUIT_GRACE: '2',
    ROO_UPDATE_PRODUCT: SYSTEM_PRODUCT,
    ROO_UPDATE_RUNNER: paths.runner,
    ...extra,
  }
}

function spawnHelper(
  paths: ReturnType<typeof setup>,
  extra: Record<string, string> = {},
) {
  writeFileSync(scriptPath, WINDOWS_INSTALL_HELPER_SCRIPT)
  return spawnSync(
    join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
    ],
    {
      windowsHide: true,
      timeout: 90_000,
      env: helperEnv(paths, extra),
    },
  )
}

function runHelper(
  paths: ReturnType<typeof setup>,
  extra: Record<string, string> = {},
) {
  const result = spawnHelper(paths, extra)
  const outcome = JSON.parse(readFileSync(paths.resultFile, 'utf8')) as {
    result: string
    reason: string
    target: string
  }
  return { status: result.status, outcome }
}

describe.skipIf(!isWindows)('Windows install helper', () => {
  it('stops what runs from the install folder, then runs setup silently into it', async () => {
    const paths = setup('ok')
    // A console program with no window: it ignores the polite close, so the
    // helper has to force it after the grace period.
    const fakeBrowser = join(paths.target, 'RooNav.exe')
    copyFileSync(join(system32, 'PING.EXE'), fakeBrowser)
    const child = spawn(fakeBrowser, ['-n', '120', '127.0.0.1'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    started.push(child)
    const exited = new Promise((resolve) => child.once('exit', resolve))
    await new Promise((resolve) => setTimeout(resolve, 500))

    const { status, outcome } = runHelper(paths)
    expect(outcome.result).toBe('ok')
    expect(status).toBe(0)
    await exited
    const args = readFileSync(paths.argsFile, 'utf8')
    expect(args).toContain(`"${paths.installer}"`)
    expect(args).toContain('/VERYSILENT')
    expect(args).toContain('/SUPPRESSMSGBOXES')
    expect(args).toContain('/CURRENTUSER')
    expect(args).not.toContain('/ALLUSERS')
    expect(args).toContain(`/DIR="${paths.target}"`)
    // The downloaded setup program is removed once it has run.
    expect(existsSync(paths.installer)).toBe(false)
  }, 60_000)

  it('updates an all-users install with /ALLUSERS', () => {
    const paths = setup('all-users')
    const { status, outcome } = runHelper(paths, { ROO_UPDATE_ALLUSERS: '1' })
    expect(outcome.result).toBe('ok')
    expect(status).toBe(0)
    const args = readFileSync(paths.argsFile, 'utf8')
    expect(args).toContain('/VERYSILENT')
    expect(args).toContain('/ALLUSERS')
    expect(args).not.toContain('/CURRENTUSER')
    expect(args).toContain(`/DIR="${paths.target}"`)
  })

  it('rejects a setup program that is not Roo before touching anything', () => {
    const paths = setup('foreign')
    const { status, outcome } = runHelper(paths, { ROO_UPDATE_PRODUCT: 'Roo' })
    expect(status).toBe(1)
    expect(outcome.result).toBe('failed')
    expect(outcome.reason).toContain('Not a Roo installer')
    expect(existsSync(paths.argsFile)).toBe(false)
    expect(existsSync(paths.installer)).toBe(true)
  })

  it('reports a failed setup and keeps the installer', () => {
    const paths = setup('setup-fails', 3)
    const { status, outcome } = runHelper(paths)
    expect(status).toBe(1)
    expect(outcome.result).toBe('failed')
    expect(outcome.reason).toContain('Setup exited with code 3')
    expect(existsSync(paths.installer)).toBe(true)
  })

  it('checks the version Roo.exe reports afterwards', () => {
    const paths = setup('wrong-version')
    const { outcome } = runHelper(paths, { ROO_UPDATE_VERSION: '9.9.9' })
    expect(outcome.result).toBe('failed')
    expect(outcome.reason).toContain('expected 9.9.9')
  })

  it('leaves an update that is already running alone', async () => {
    const paths = setup('twice')
    // The first helper's setup takes a few seconds; the second starts meanwhile.
    writeFileSync(
      paths.runner,
      `@echo off\r\necho run>> "${paths.argsFile}"\r\n"${join(system32, 'PING.EXE')}" -n 6 127.0.0.1 >nul\r\nexit /b 0\r\n`,
    )
    writeFileSync(scriptPath, WINDOWS_INSTALL_HELPER_SCRIPT)
    const first = spawn(
      join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
      ],
      { stdio: 'ignore', windowsHide: true, env: helperEnv(paths) },
    )
    started.push(first)
    const finished = new Promise((resolve) => first.once('exit', resolve))
    while (!existsSync(paths.argsFile)) await Bun.sleep(50)

    const second = spawnHelper(paths)
    expect(second.status).toBe(0)
    // Only the running update reports a result.
    expect(existsSync(paths.resultFile)).toBe(false)
    expect(await finished).toBe(0)
    expect(readFileSync(paths.argsFile, 'utf8').match(/run/g)).toHaveLength(1)
    expect(JSON.parse(readFileSync(paths.resultFile, 'utf8')).result).toBe('ok')
  }, 60_000)

  it('refuses a folder with no Roo.exe', () => {
    const paths = setup('no-roo')
    rmSync(join(paths.target, 'Roo.exe'))
    const { outcome } = runHelper(paths)
    expect(outcome.result).toBe('failed')
    expect(outcome.reason).toContain('No Roo.exe')
  })
})
