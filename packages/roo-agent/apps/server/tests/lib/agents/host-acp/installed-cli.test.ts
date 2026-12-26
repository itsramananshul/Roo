/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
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
  resolveWindowsShimTarget,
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

  it('reads the version again a minute after a failed read', () => {
    const bin = join(root, 'login-bin')
    const path = fakeCli(bin, 'codex', 'codex-cli 0.175.0')
    const busy = join(root, 'busy')
    writeFileSync(busy, '')
    writeFileSync(
      path,
      `#!/bin/sh\n[ -e '${busy}' ] && exit 1\necho 'codex-cli 0.175.0'\n`,
      { mode: 0o755 },
    )
    const input = {
      spec: CODEX,
      env: { PATH: '/nonexistent' },
      platform: 'darwin' as const,
      home: root,
      resolveLoginShellPath: () => bin,
    }
    expect(resolveInstalledCli(input)).toBeNull()
    rmSync(busy)
    // A CLI that hangs must not hold up every launch, so not at once.
    expect(resolveInstalledCli(input)).toBeNull()
    const later = Date.now() + 61_000
    const clock = spyOn(Date, 'now').mockReturnValue(later)
    try {
      expect(resolveInstalledCli(input)).toBe(path)
    } finally {
      clock.mockRestore()
    }
  })
})

/** npm's cmd-shim output for a package whose bin is `target`. */
function npmShim(dir: string, name: string, target: string): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(
    path,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      '',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      '',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
      '',
    ].join('\r\n'),
  )
  return path
}

function touch(path: string): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '')
  return path
}

/**
 * The Agent SDK spawns CLAUDE_CODE_EXECUTABLE without a shell, which Node
 * refuses for a `.cmd`; the shim's own target is what it can run.
 */
describe('Windows npm shim for Claude Code', () => {
  it('reads the script an npm shim runs', () => {
    const bin = join(root, 'npm')
    const cli = touch(
      join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
    )
    const shim = npmShim(
      bin,
      'claude.cmd',
      'node_modules\\@anthropic-ai\\claude-code\\cli.js',
    )
    expect(resolveWindowsShimTarget(shim)).toBe(cli)
  })

  it('reads the native binary an npm shim runs', () => {
    const bin = join(root, 'npm')
    const exe = touch(
      join(
        bin,
        'node_modules',
        '@anthropic-ai',
        'claude-code',
        'bin',
        'claude.exe',
      ),
    )
    const shim = npmShim(
      bin,
      'claude.cmd',
      'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
    )
    expect(resolveWindowsShimTarget(shim)).toBe(exe)
  })

  it('gives up on a shim whose target is missing or unknown', () => {
    const bin = join(root, 'npm')
    expect(
      resolveWindowsShimTarget(
        npmShim(bin, 'claude.cmd', 'node_modules\\gone\\cli.js'),
      ),
    ).toBeNull()
    touch(join(bin, 'node_modules', 'x', 'run.cjs'))
    expect(
      resolveWindowsShimTarget(
        npmShim(bin, 'other.cmd', 'node_modules\\x\\run.cjs'),
      ),
    ).toBeNull()
    expect(resolveWindowsShimTarget(join(bin, 'absent.cmd'))).toBeNull()
  })

  it('names the shim target, not the .cmd, in CLAUDE_CODE_EXECUTABLE', () => {
    const bin = join(root, 'npm')
    const cli = touch(
      join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
    )
    npmShim(
      bin,
      'claude.cmd',
      'node_modules\\@anthropic-ai\\claude-code\\cli.js',
    )
    expect(
      resolveInstalledCli({
        spec: CLAUDE,
        env: { Path: bin },
        platform: 'win32',
        home: root,
        readVersion: () => '2.1.400 (Claude Code)',
      }),
    ).toBe(cli)
  })

  it('keeps the shipped CLI when the shim cannot be resolved', () => {
    const bin = join(root, 'npm')
    npmShim(bin, 'claude.cmd', 'node_modules\\gone\\cli.js')
    expect(
      resolveInstalledCli({
        spec: CLAUDE,
        env: { Path: bin },
        platform: 'win32',
        home: root,
        readVersion: () => '2.1.400 (Claude Code)',
      }),
    ).toBeNull()
  })
})
