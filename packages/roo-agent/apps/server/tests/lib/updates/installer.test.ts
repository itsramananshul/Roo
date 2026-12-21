/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  isProgramFilesInstallDir,
  logSpawnError,
  spawnDetached,
  spawnHiddenRelay,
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
