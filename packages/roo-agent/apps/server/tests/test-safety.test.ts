/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnBrowser } from './__helpers__/browser'
import {
  ALLOW_INSTALLED_BROWSER_ENV,
  assertSafeTestBrowserBinary,
  assertSafeTestPort,
  assertSafeTestProfilePath,
  isInstalledRooBrowserPath,
  isInstalledRooDataPath,
  isTestProcessCommand,
  resolveTestBrowserBinary,
} from './__helpers__/test-safety'

const originalEnv = {
  ROO_BINARY: process.env.ROO_BINARY,
  BROWSEROS_BINARY: process.env.BROWSEROS_BINARY,
  [ALLOW_INSTALLED_BROWSER_ENV]: process.env[ALLOW_INSTALLED_BROWSER_ENV],
}
const dirs: string[] = []

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

beforeEach(() => {
  delete process.env.ROO_BINARY
  delete process.env.BROWSEROS_BINARY
  delete process.env[ALLOW_INSTALLED_BROWSER_ENV]
})

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    setEnv(key, value)
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('installed Roo guards', () => {
  it('skips when ROO_BINARY is not set', () => {
    const result = resolveTestBrowserBinary()
    expect(result.binary).toBeUndefined()
    expect(result.skipReason).toContain('ROO_BINARY is not set')
  })

  it.each([
    '/Applications/Roo.app/Contents/Resources/Browser.app/Contents/MacOS/Roo Navigator',
    'C:\\Program Files\\Roo\\Roo.exe',
    'C:\\Users\\me\\AppData\\Local\\Programs\\Roo\\Roo.exe',
    '%LOCALAPPDATA%\\Programs\\Roo\\Roo.exe',
  ])('recognises and refuses the installed Roo at %s', (path) => {
    expect(isInstalledRooBrowserPath(path)).toBe(true)
    process.env.ROO_BINARY = path
    expect(resolveTestBrowserBinary().binary).toBeUndefined()
    expect(resolveTestBrowserBinary().skipReason).toContain(
      'Refusing to run browser-backed tests',
    )
    expect(() => assertSafeTestBrowserBinary(path)).toThrow(
      ALLOW_INSTALLED_BROWSER_ENV,
    )
  })

  it('allows an installed path only with the explicit override', () => {
    process.env[ALLOW_INSTALLED_BROWSER_ENV] = '1'
    expect(() =>
      assertSafeTestBrowserBinary('/Applications/Roo.app/Roo'),
    ).not.toThrow()
    process.env.ROO_BINARY = '/Applications/Roo.app/Roo'
    expect(resolveTestBrowserBinary().binary).toBe('/Applications/Roo.app/Roo')
  })

  it('refuses a harmless stand-in placed at an installed-looking path without starting it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'roo-standin-'))
    dirs.push(root)
    const marker = join(root, 'started.txt')
    const binaryPath = join(
      root,
      'Applications',
      'Roo.app',
      'Contents',
      'Resources',
      'Browser.app',
      'Contents',
      'MacOS',
      'Roo Navigator',
    )
    mkdirSync(dirname(binaryPath), { recursive: true })
    writeFileSync(binaryPath, `#!/bin/sh\necho started > "${marker}"\n`)
    chmodSync(binaryPath, 0o755)
    const linkedPath = join(root, 'browser-link')
    symlinkSync(binaryPath, linkedPath)
    expect(isInstalledRooBrowserPath(linkedPath)).toBe(true)
    expect(() => assertSafeTestBrowserBinary(linkedPath)).toThrow(
      'Refusing to start the installed Roo browser',
    )
    const linkedDirectory = join(root, 'linked-applications')
    symlinkSync(join(root, 'Applications'), linkedDirectory)
    const viaDirectoryLink = join(
      linkedDirectory,
      'Roo.app',
      'Contents',
      'Resources',
      'Browser.app',
      'Contents',
      'MacOS',
      'Roo Navigator',
    )
    expect(isInstalledRooBrowserPath(viaDirectoryLink)).toBe(true)
    expect(() => assertSafeTestBrowserBinary(viaDirectoryLink)).toThrow(
      'Refusing to start the installed Roo browser',
    )
    process.env.ROO_BINARY = binaryPath

    expect(isInstalledRooBrowserPath(binaryPath)).toBe(true)
    expect(resolveTestBrowserBinary().binary).toBeUndefined()
    await expect(
      spawnBrowser({
        cdpPort: 9050,
        serverPort: 9051,
        extensionPort: 9052,
        binaryPath,
        userDataDir: root,
        headless: true,
        extraArgs: [],
      }),
    ).rejects.toThrow('Refusing to start the installed Roo browser')
    expect(existsSync(marker)).toBe(false)
  })

  it('refuses the installed Roo default ports and profile paths', () => {
    for (const port of [9216, 9311]) {
      expect(() => assertSafeTestPort(port)).toThrow(
        'default port of the installed Roo',
      )
    }
    expect(() => assertSafeTestPort(9050, 'CDP port')).not.toThrow()
    expect(
      isInstalledRooDataPath(
        '/Users/me/Library/Application Support/Roo/profile',
      ),
    ).toBe(true)
    expect(
      isInstalledRooDataPath('C:\\Users\\me\\AppData\\Local\\Roo\\data'),
    ).toBe(true)
    expect(isInstalledRooDataPath('/Users/me/.roo')).toBe(true)
    expect(isInstalledRooDataPath('C:\\Users\\me\\.roo')).toBe(true)
    expect(() =>
      assertSafeTestProfilePath(
        '/Users/me/Library/Application Support/Roo/profile',
      ),
    ).toThrow('installed Roo data/profile folder')
    expect(() => assertSafeTestProfilePath('/Users/me/.roo')).toThrow(
      'installed Roo data/profile folder',
    )
    expect(() => assertSafeTestProfilePath('/tmp/roo-test-abc')).not.toThrow()

    const root = mkdtempSync(join(tmpdir(), 'roo-profile-link-'))
    dirs.push(root)
    const installedProfile = join(
      root,
      'Library',
      'Application Support',
      'Roo',
      'profile',
    )
    mkdirSync(installedProfile, { recursive: true })
    const profileLink = join(root, 'profile-link')
    symlinkSync(installedProfile, profileLink)
    expect(isInstalledRooDataPath(profileLink)).toBe(true)
    expect(() => assertSafeTestProfilePath(profileLink)).toThrow(
      'installed Roo data/profile folder',
    )
  })

  it('recognises only test-started process command lines', () => {
    expect(
      isTestProcessCommand(
        '/Applications/Google Chrome --user-data-dir=/tmp/roo-test-abc about:blank',
      ),
    ).toBe(true)
    expect(
      isTestProcessCommand(
        '/Applications/Google Chrome --user-data-dir=/tmp/roo-concurrency-it-123 about:blank',
      ),
    ).toBe(true)
    expect(
      isTestProcessCommand(
        'bun /repo/src/index.ts --config /tmp/roo-server-config-xyz/sidecar.json',
      ),
    ).toBe(true)
    expect(
      isTestProcessCommand(
        '/Applications/Roo.app/Contents/Resources/Browser.app/Contents/MacOS/Roo Navigator',
      ),
    ).toBe(false)
    expect(isTestProcessCommand('bun run cleanup.sh')).toBe(false)
  })
})
