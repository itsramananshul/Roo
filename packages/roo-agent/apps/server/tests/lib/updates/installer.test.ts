/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isProgramFilesInstallDir,
  logSpawnError,
  spawnDetached,
  spawnHiddenRelay,
  startWindowsInstall,
} from '../../../src/lib/updates/installer'

describe('Windows all-users install detection', () => {
  const env: NodeJS.ProcessEnv = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramW6432: 'C:\\Program Files',
  }

  it('matches folders inside any Program Files folder', () => {
    expect(isProgramFilesInstallDir('C:\\Program Files\\Roo', env)).toBe(true)
    expect(isProgramFilesInstallDir('c:\\program files\\roo\\', env)).toBe(true)
    expect(isProgramFilesInstallDir('C:\\Program Files (x86)\\Roo', env)).toBe(
      true,
    )
    expect(isProgramFilesInstallDir('C:/Program Files/Roo', env)).toBe(true)
  })

  it('leaves per-user and lookalike folders per-user', () => {
    expect(
      isProgramFilesInstallDir(
        'C:\\Users\\a\\AppData\\Local\\Programs\\Roo',
        env,
      ),
    ).toBe(false)
    expect(isProgramFilesInstallDir('C:\\ProgramFilesExtra\\Roo', env)).toBe(
      false,
    )
    expect(isProgramFilesInstallDir('D:\\Roo', env)).toBe(false)
    expect(isProgramFilesInstallDir('', env)).toBe(false)
  })

  it('reads environment names case-insensitively', () => {
    expect(
      isProgramFilesInstallDir('C:\\Program Files\\Roo', {
        PROGRAMFILES: 'C:\\Program Files',
      }),
    ).toBe(true)
  })
})

describe('Windows all-users install outside Program Files', () => {
  async function allUsersFlag(registered: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'roo-custom-folder-'))
    writeFileSync(join(dir, 'Roo.exe'), '')
    let flag: string | undefined
    await startWindowsInstall({
      installerPath: join(dir, 'setup.exe'),
      installDir: dir,
      updatesDir: dir,
      env: { ProgramFiles: 'C:\\Program Files' },
      keyExists: async (key) => registered.some((hive) => key.startsWith(hive)),
      spawner: (_command, _args, env) => {
        flag = env.ROO_UPDATE_ALLUSERS
      },
    })
    rmSync(dir, { recursive: true, force: true })
    return flag
  }

  it('is updated for all users', async () => {
    expect(await allUsersFlag(['HKLM'])).toBe('1')
  })

  it('stays per-user when Roo is registered for this user', async () => {
    expect(await allUsersFlag(['HKCU'])).toBeUndefined()
    expect(await allUsersFlag(['HKLM', 'HKCU'])).toBeUndefined()
    expect(await allUsersFlag([])).toBeUndefined()
  })
})

/**
 * A helper that cannot start reports it as an 'error' event. Without a
 * listener Node rethrows that event and the whole server goes down.
 */
describe('install helper spawners', () => {
  it('handles a spawn error instead of rethrowing it', () => {
    const child = new EventEmitter()
    logSpawnError(child)
    expect(() =>
      child.emit('error', new Error('spawn powershell.exe ENOENT')),
    ).not.toThrow()
  })

  for (const [name, spawner] of [
    ['detached', spawnDetached],
    ['hidden relay', spawnHiddenRelay],
  ] as const) {
    it(`survives a missing program (${name})`, async () => {
      expect(() =>
        spawner('/nonexistent/roo-install-helper', [], {}),
      ).not.toThrow()
      // The spawn failure arrives asynchronously as the 'error' event.
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
  }
})
