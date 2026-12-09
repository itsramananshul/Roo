/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Version parsing for Roo's GitHub-release updater. Release tags are written
 * either `v0.0.170` or `0.0.170`; both mean the same version. Comparison is
 * semver-ish: numeric dot parts (any count, missing parts read as 0), then a
 * pre-release suffix ranks below the same version without one.
 */

export interface ParsedVersion {
  /** The canonical form without a leading `v`, e.g. `0.0.170`. */
  normalized: string
  parts: number[]
  prerelease: string | null
}

const VERSION_PATTERN =
  /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/** Parses a tag or version string; returns null for anything unrecognisable. */
export function parseVersion(
  input: string | null | undefined,
): ParsedVersion | null {
  const trimmed = input?.trim()
  if (!trimmed) return null
  const match = VERSION_PATTERN.exec(trimmed)
  if (!match) return null
  const core = match[1] as string
  const parts = core.split('.').map((part) => Number.parseInt(part, 10))
  if (parts.some((part) => !Number.isSafeInteger(part))) return null
  const prerelease = match[2] ?? null
  return {
    normalized: prerelease ? `${core}-${prerelease}` : core,
    parts,
    prerelease,
  }
}

/** Strips a leading `v` from a tag; returns null when the tag is not a version. */
export function normalizeVersionTag(
  tag: string | null | undefined,
): string | null {
  return parseVersion(tag)?.normalized ?? null
}

/** Orders one pair of dot-separated pre-release identifiers (semver rules). */
function compareIdentifier(l: string, r: string): number {
  const ln = /^\d+$/.test(l) ? Number(l) : null
  const rn = /^\d+$/.test(r) ? Number(r) : null
  if (ln !== null && rn !== null) return Math.sign(ln - rn)
  if (ln !== null) return -1
  if (rn !== null) return 1
  return l === r ? 0 : l < r ? -1 : 1
}

function comparePrerelease(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  const left = a.split('.')
  const right = b.split('.')
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const l = left[i]
    const r = right[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const order = compareIdentifier(l, r)
    if (order !== 0) return order
  }
  return 0
}

/**
 * Orders two versions: negative when `a` is older, positive when newer, 0 when
 * equal. Returns null when either side cannot be parsed, so callers keep the
 * result unknown instead of guessing.
 */
export function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  const length = Math.max(left.parts.length, right.parts.length)
  for (let i = 0; i < length; i++) {
    const l = left.parts[i] ?? 0
    const r = right.parts[i] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  return comparePrerelease(left.prerelease, right.prerelease)
}
