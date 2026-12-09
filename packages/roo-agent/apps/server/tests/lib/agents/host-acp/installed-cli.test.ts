/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HOST_ACP_ADAPTER_CONFIG } from '../../../../src/lib/agents/host-acp/config'
import {
  isAtLeastVersion,
  parseCliVersion,
  readCliVersion,
  resetInstalledCliCache,
  resolveInstalledCli,
} from '../../../../src/lib/agents/host-acp/installed-cli'

const CODEX = HOST_ACP_ADAPTER_CONFIG.codex.installedCli
const CLAUDE = HOST_ACP_ADAPTER_CONFIG.claude.installedCli

let root: string

function fakeCli(dir: string, name: string, versionLine: string): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\necho '${versionLine}'\n`, { mode: 0o755 })
  return path
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'roo-installed-cli-'))
  resetInstalledCliCache()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('version helpers', () => {
  it('reads the version out of each CLI banner', () => {
    expect(parseCliVersion('codex-cli 0.175.0')).toEqual([0, 175, 0])
    expect(parseCliVersion('2.1.340 (Claude Code)')).toEqual([2, 1, 340])
    expect(parseCliVersion('no version here')).toBeNull()
  })

  it('compares numerically, not as text', () => {
    expect(isAtLeastVersion('codex-cli 0.175.0', '0.172.0')).toBe(true)
    expect(isAtLeastVersion('codex-cli 0.172.0', '0.172.0')).toBe(true)
    expect(isAtLeastVersion('codex-cli 0.156.1', '0.172.0')).toBe(false)
    expect(isAtLeastVersion('2.1.1000', '2.1.337')).toBe(true)
    expect(isAtLeastVersion('garbled', '0.172.0')).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('resolveInstalledCli', () => {
  it('names a CLI on the login-shell PATH that is at least the shipped one', () => {
    const bin = join(root, 'login-bin')
    const path = fakeCli(bin, 'codex', 'codex-cli 0.175.0')
    expect(
      resolveInstalledCli({
        spec: CODEX,
        env: { PATH: '/nonexistent' },
        platform: 'darwin',
        home: root,
        resolveLoginShellPath: () => bin,
      }),
    ).toBe(path)
  })

  it('keeps the shipped CLI when the installed one is older', () => {
    const bin = join(root, 'login-bin')
    fakeCli(bin, 'codex', 'codex-cli 0.156.1')
    expect(
      resolveInstalledCli({
        spec: CODEX,
        env: { PATH: '/nonexistent' },
        platform: 'darwin',
        home: root,
        resolveLoginShellPath: () => bin,
      }),
    ).toBeNull()
  })

  it('finds a CLI in an installer directory the login PATH misses', () => {
    const path = fakeCli(
      join(root, '.local', 'bin'),
      'claude',
      '2.1.340 (Claude Code)',
    )
    expect(
      resolveInstalledCli({
        spec: CLAUDE,
        env: { PATH: '/nonexistent' },
        platform: 'darwin',
        home: root,
        resolveLoginShellPath: () => undefined,
      }),
    ).toBe(path)
  })

  it('keeps the shipped CLI when none is installed or its version is unreadable', () => {
    const input = {
      spec: CODEX,
      env: { PATH: '/nonexistent' },
      platform: 'darwin' as const,
      home: root,
      resolveLoginShellPath: () => join(root, 'login-bin'),
    }
    expect(resolveInstalledCli(input)).toBeNull()
    fakeCli(join(root, 'login-bin'), 'codex', 'codex')
    expect(resolveInstalledCli(input)).toBeNull()
  })

  it('leaves a path the user already exported to the adapter', () => {
    const bin = join(root, 'login-bin')
    fakeCli(bin, 'codex', 'codex-cli 0.175.0')
    expect(
      resolveInstalledCli({
        spec: CODEX,
        env: { PATH: bin, CODEX_PATH: '/their/codex' },
        platform: 'darwin',
        home: root,
        resolveLoginShellPath: () => bin,
      }),
    ).toBeNull()
  })

  it('reads the version once per unchanged binary', () => {
    const bin = join(root, 'login-bin')
    const path = fakeCli(bin, 'codex', 'codex-cli 0.175.0')
    expect(readCliVersion(path)).toBe('codex-cli 0.175.0')
    let reads = 0
    const input = {
      spec: CODEX,
      env: { PATH: '/nonexistent' },
      platform: 'darwin' as const,
      home: root,
      resolveLoginShellPath: () => bin,
    }
    const counting = (target: string) => {
      reads++
      return readCliVersion(target)
    }
    expect(resolveInstalledCli({ ...input, readVersion: counting })).toBe(path)
    expect(reads).toBe(1)
    // The default reader caches by path, size and mtime.
    expect(resolveInstalledCli(input)).toBe(path)
    expect(resolveInstalledCli(input)).toBe(path)
  })
})
