import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  expectedAssetNames,
  selectReleaseAsset,
  toUpdateTarget,
} from '../../../src/lib/updates/asset-selection'
import {
  detectRunningAppBundle,
  findOutermostAppBundle,
  resolveCurrentVersion,
} from '../../../src/lib/updates/current-version'
import {
  compareVersions,
  normalizeVersionTag,
  parseVersion,
} from '../../../src/lib/updates/version-compare'

describe('version comparison', () => {
  it('treats v-prefixed and bare tags as the same version', () => {
    expect(normalizeVersionTag('v0.0.170')).toBe('0.0.170')
    expect(normalizeVersionTag('0.0.170')).toBe('0.0.170')
    expect(compareVersions('v0.0.170', '0.0.170')).toBe(0)
  })

  it('orders numerically, not lexically', () => {
    expect(compareVersions('0.0.170', '0.0.169')).toBe(1)
    expect(compareVersions('0.0.169', '0.0.170')).toBe(-1)
    expect(compareVersions('0.0.1000', '0.0.999')).toBe(1)
    expect(compareVersions('0.1.0', '0.0.999')).toBe(1)
  })

  it('reads missing parts as zero', () => {
    expect(compareVersions('1.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.0.1', '1.0')).toBe(1)
  })

  it('ranks a pre-release below its release', () => {
    expect(compareVersions('0.0.170-beta.1', '0.0.170')).toBe(-1)
    expect(compareVersions('0.0.170-beta.2', '0.0.170-beta.1')).toBe(1)
    expect(compareVersions('0.0.170-alpha', '0.0.170-beta')).toBe(-1)
    expect(compareVersions('0.0.170-1', '0.0.170-alpha')).toBe(-1)
  })

  it('returns null for unparseable input instead of guessing', () => {
    expect(parseVersion('latest')).toBeNull()
    expect(parseVersion('')).toBeNull()
    expect(compareVersions('nightly', '0.0.169')).toBeNull()
  })
})

const ASSETS = [
  { name: 'Roo-0.0.170-arm64.dmg' },
  { name: 'Roo-0.0.170-x64.dmg' },
  { name: 'RooSetup-0.0.170.exe' },
  { name: 'Roo-0.0.170-x64-setup.exe' },
  { name: 'Roo-0.0.169-arm64.dmg' },
  { name: 'checksums.txt' },
]

describe('asset selection', () => {
  it('picks the canonical macOS asset by arch', () => {
    expect(selectReleaseAsset(ASSETS, '0.0.170', 'darwin', 'arm64')?.name).toBe(
      'Roo-0.0.170-arm64.dmg',
    )
    expect(selectReleaseAsset(ASSETS, '0.0.170', 'darwin', 'x64')?.name).toBe(
      'Roo-0.0.170-x64.dmg',
    )
  })

  it('picks the Windows installer', () => {
    expect(selectReleaseAsset(ASSETS, '0.0.170', 'win32', 'x64')?.name).toBe(
      'Roo-0.0.170-x64-setup.exe',
    )
    // The x64 build also serves Windows on ARM (emulated).
    expect(selectReleaseAsset(ASSETS, '0.0.170', 'win32', 'arm64')?.name).toBe(
      'Roo-0.0.170-x64-setup.exe',
    )
  })

  it('accepts the macOS-/Windows- fallback names', () => {
    expect(
      selectReleaseAsset(
        [{ name: 'RooSetup-0.0.171.exe' }],
        '0.0.171',
        'win32',
        'x64',
      )?.name,
    ).toBe('RooSetup-0.0.171.exe')
    const fallback = [
      { name: 'Roo-0.0.171-macOS-arm64.dmg' },
      { name: 'Roo-0.0.171-Windows-x64-Setup.exe' },
    ]
    expect(
      selectReleaseAsset(fallback, '0.0.171', 'darwin', 'arm64')?.name,
    ).toBe('Roo-0.0.171-macOS-arm64.dmg')
    expect(selectReleaseAsset(fallback, '0.0.171', 'win32', 'x64')?.name).toBe(
      'Roo-0.0.171-Windows-x64-Setup.exe',
    )
  })

  it('prefers the canonical name when both exist', () => {
    const both = [
      { name: 'Roo-0.0.171-macOS-arm64.dmg' },
      { name: 'Roo-0.0.171-arm64.dmg' },
    ]
    expect(selectReleaseAsset(both, '0.0.171', 'darwin', 'arm64')?.name).toBe(
      'Roo-0.0.171-arm64.dmg',
    )
    expect(expectedAssetNames('0.0.171', 'darwin', 'arm64')[0]).toBe(
      'Roo-0.0.171-arm64.dmg',
    )
  })

  it('never picks another version or arch', () => {
    expect(selectReleaseAsset(ASSETS, '0.0.171', 'darwin', 'arm64')).toBeNull()
    expect(
      selectReleaseAsset(
        [{ name: 'Roo-0.0.170-x64.dmg' }],
        '0.0.170',
        'darwin',
        'arm64',
      ),
    ).toBeNull()
  })

  it('maps only shipped platforms', () => {
    expect(toUpdateTarget('darwin', 'arm64')).toEqual({
      platform: 'darwin',
      arch: 'arm64',
    })
    expect(toUpdateTarget('linux', 'x64')).toBeNull()
    expect(toUpdateTarget('darwin', 'ia32')).toBeNull()
  })
})

describe('current version', () => {
  it('finds the outermost bundle, not the nested Browser.app', () => {
    expect(
      findOutermostAppBundle(
        '/Applications/Roo.app/Contents/Resources/Browser.app/Contents/MacOS/x',
      ),
    ).toBe('/Applications/Roo.app')
    expect(
      detectRunningAppBundle({
        resourcesDir:
          '/Users/x/Apps/Roo.app/Contents/Resources/server/resources',
        env: {},
      }),
    ).toBe('/Users/x/Apps/Roo.app')
    expect(
      detectRunningAppBundle({
        resourcesDir: '/tmp/res',
        execPath: '/usr/bin/bun',
        env: {},
      }),
    ).toBeNull()
    expect(
      detectRunningAppBundle({ env: { ROO_APP_BUNDLE_PATH: '/Opt/Roo.app' } }),
    ).toBe('/Opt/Roo.app')
  })

  it('prefers the bundle version, then the server version, else unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-current-'))
    const bundle = join(dir, 'Roo.app')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    writeFileSync(
      join(bundle, 'Contents/Info.plist'),
      '<plist><dict><key>CFBundleShortVersionString</key><string>0.0.171</string></dict></plist>',
    )
    expect(
      resolveCurrentVersion({ bundlePath: bundle, serverVersion: '0.0.169' }),
    ).toEqual({
      version: '0.0.171',
      source: 'bundle',
    })
    expect(
      resolveCurrentVersion({ bundlePath: dir, serverVersion: '0.0.169' }),
    ).toEqual({
      version: '0.0.169',
      source: 'server',
    })
    expect(
      resolveCurrentVersion({ bundlePath: null, serverVersion: '0.0.0-dev' }),
    ).toEqual({
      version: null,
      source: 'unknown',
    })
  })
})
