/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Picks the installer for this machine out of a GitHub release's assets.
 *
 * Canonical names (what the packaging produces and RELEASING.md documents):
 *   macOS Apple Silicon  Roo-<ver>-arm64.dmg
 *   macOS Intel          Roo-<ver>-x64.dmg
 *   Windows x64          Roo-<ver>-x64-setup.exe
 * Accepted fallbacks, tried after the canonical name:
 *   macOS                Roo-<ver>-macOS-arm64.dmg / Roo-<ver>-macOS-x64.dmg
 *   Windows              RooSetup-<ver>.exe / Roo-<ver>-Windows-x64-Setup.exe
 *
 * `<ver>` is the release version without a leading `v`. Matching is exact
 * (case-insensitive) on purpose: an asset for another version or architecture
 * must never be installed by accident.
 */

export interface ReleaseAssetInfo {
  name: string
  size: number
  url: string
  /** GitHub's `digest` field, e.g. `sha256:<hex>`, when the API returns one. */
  digest?: string | null
}

export type UpdatePlatform = 'darwin' | 'win32'
export type UpdateArch = 'arm64' | 'x64'

/** Candidate asset names for a platform, most preferred first. */
export function expectedAssetNames(
  version: string,
  platform: UpdatePlatform,
  arch: UpdateArch,
): string[] {
  if (platform === 'darwin') {
    return [`Roo-${version}-${arch}.dmg`, `Roo-${version}-macOS-${arch}.dmg`]
  }
  // Only an x64 Windows installer is published; it also runs on Windows on
  // ARM through emulation, so arch does not narrow the choice there.
  return [
    `Roo-${version}-x64-setup.exe`,
    `RooSetup-${version}.exe`,
    `Roo-${version}-Windows-x64-Setup.exe`,
  ]
}

/** True for a downloaded installer of any version, also an unfinished one. */
export function isInstallerName(name: string): boolean {
  return /^Roo(Setup)?-\d[A-Za-z0-9.-]*\.(dmg|exe)(\.part)?$/.test(name)
}

/** Returns the installer asset for this platform and arch, or null if none fits. */
export function selectReleaseAsset<T extends Pick<ReleaseAssetInfo, 'name'>>(
  assets: readonly T[],
  version: string,
  platform: UpdatePlatform,
  arch: UpdateArch,
): T | null {
  const byName = new Map(
    assets.map((asset) => [asset.name.toLowerCase(), asset]),
  )
  for (const name of expectedAssetNames(version, platform, arch)) {
    const asset = byName.get(name.toLowerCase())
    if (asset) return asset
  }
  return null
}

/** Maps Node's platform/arch to the updater's, or null when Roo ships nothing for it. */
export function toUpdateTarget(
  platform: NodeJS.Platform,
  arch: string,
): { platform: UpdatePlatform; arch: UpdateArch } | null {
  if (platform !== 'darwin' && platform !== 'win32') return null
  if (arch !== 'arm64' && arch !== 'x64') return null
  return { platform, arch }
}
