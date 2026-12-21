/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWindowsInstall } from '../../../src/lib/updates/installer'
import {
  buildWindowsRelaunchEnvironment,
  WINDOWS_MACHINE_ENV_KEY,
  WINDOWS_USER_ENV_KEY,
  type WindowsRegistryReader,
  type WindowsRegistryValue,
} from '../../../src/lib/updates/windows-environment'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function fakeReader(values: {
  machine: WindowsRegistryValue[]
  user: WindowsRegistryValue[]
}): WindowsRegistryReader {
  return (hive, subkey) => {
    if (hive === 'HKLM' && subkey === WINDOWS_MACHINE_ENV_KEY) {
      return values.machine
    }
    if (hive === 'HKCU' && subkey === WINDOWS_USER_ENV_KEY) {
      return values.user
    }
    return []
  }
}

describe('buildWindowsRelaunchEnvironment', () => {
  const env: NodeJS.ProcessEnv = {
    USERPROFILE: 'C:\\Users\\ann',
    APPDATA: 'C:\\Users\\ann\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\ann\\AppData\\Local',
    SystemDrive: 'C:',
    PATH: 'C:\\stripped',
    SECRET_TOKEN: 'do-not-inherit',
  }

  const reader = fakeReader({
    machine: [
      { name: 'SystemRoot', type: 'REG_SZ', value: 'C:\\Windows' },
      {
        name: 'Path',
        type: 'REG_EXPAND_SZ',
        value: '%SystemRoot%\\system32;%SystemRoot%',
      },
      {
        name: 'MACHINE_LITERAL',
        type: 'REG_SZ',
        value: '%SystemRoot%\\keep-literal',
      },
      {
        name: 'DRIVERDATA',
        type: 'REG_EXPAND_SZ',
        value: '%SystemDrive%\\Drivers',
      },
      { name: 'MACHINE_SHARED', type: 'REG_SZ', value: 'machine' },
      { name: 'MACHINE_ONLY', type: 'REG_SZ', value: 'machine-only' },
    ],
    user: [
      {
        name: 'Path',
        type: 'REG_EXPAND_SZ',
        value: '%USERPROFILE%\\bin;C:\\Tools',
      },
      {
        name: 'TEMP',
        type: 'REG_EXPAND_SZ',
        value: '%USERPROFILE%\\AppData\\Local\\Temp',
      },
      { name: 'USER_VAR', type: 'REG_SZ', value: 'user' },
      { name: 'MACHINE_SHARED', type: 'REG_SZ', value: 'user' },
      {
        name: 'EXPANDS_USER',
        type: 'REG_EXPAND_SZ',
        value: '%USER_VAR%-%SystemRoot%',
      },
      { name: 'USER_ONLY', type: 'REG_SZ', value: 'user-only' },
    ],
  })

  it('merges machine and user registry values, expands REG_EXPAND_SZ and joins Path', () => {
    const result = buildWindowsRelaunchEnvironment({
      env,
      readRegistry: reader,
    })

    expect(result.Path).toBe(
      'C:\\Windows\\system32;C:\\Windows;C:\\Users\\ann\\bin;C:\\Tools',
    )
    expect(result.TEMP).toBe('C:\\Users\\ann\\AppData\\Local\\Temp')
    expect(result.DRIVERDATA).toBe('C:\\Drivers')
    expect(result.MACHINE_LITERAL).toBe('%SystemRoot%\\keep-literal')
    expect(result.MACHINE_SHARED).toBe('user')
    expect(result.EXPANDS_USER).toBe('user-C:\\Windows')
    expect(result.MACHINE_ONLY).toBe('machine-only')
    expect(result.USER_ONLY).toBe('user-only')
    expect(result.USERPROFILE).toBe('C:\\Users\\ann')
    expect(result.APPDATA).toBe('C:\\Users\\ann\\AppData\\Roaming')
    expect(result.LOCALAPPDATA).toBe('C:\\Users\\ann\\AppData\\Local')
    expect(result.SECRET_TOKEN).toBeUndefined()
  })

  it('keeps session basics when the registry cannot be read', () => {
    const result = buildWindowsRelaunchEnvironment({
      env,
      readRegistry: () => {
        throw new Error('registry unavailable')
      },
    })

    expect(result.USERPROFILE).toBe('C:\\Users\\ann')
    expect(result.PATH).toBe('C:\\stripped')
    expect(result.SECRET_TOKEN).toBeUndefined()
  })

  it('passes the rebuilt environment to the hidden helper', async () => {
    const root = mkdtempSync(join(tmpdir(), 'roo-win-install-env-'))
    roots.push(root)
    const installDir = join(root, 'Roo')
    const updatesDir = join(root, 'updates')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(updatesDir, { recursive: true })
    writeFileSync(join(installDir, 'Roo.exe'), '')
    let capturedEnv: Record<string, string> = {}
    await startWindowsInstall({
      installerPath: join(root, 'setup.exe'),
      installDir,
      updatesDir,
      env,
      readRegistry: reader,
      spawner: (_command, _args, spawnEnv) => {
        capturedEnv = spawnEnv
      },
    })

    expect(capturedEnv.USER_ONLY).toBe('user-only')
    expect(capturedEnv.Path).toContain('C:\\Tools')
    expect(capturedEnv.ROO_UPDATE_TARGET).toBe(installDir)
    expect(capturedEnv.SECRET_TOKEN).toBeUndefined()
  })
})
