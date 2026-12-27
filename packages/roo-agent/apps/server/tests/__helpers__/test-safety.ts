/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Guards that keep tests away from the owner's installed Roo: its app binary,
 * its ports and its data/profile folder.
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { readEnv } from '@roo/shared/env/roo-env'

/** Explicit opt-in needed to use an installed Roo binary in a test. */
export const ALLOW_INSTALLED_BROWSER_ENV = 'ROO_TEST_ALLOW_INSTALLED_BROWSER'

/** Default ports of an installed Roo: never bind, probe or kill them in tests. */
export const INSTALLED_ROO_PORTS = new Set([9216, 9311])

function normalize(value: string): string {
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function looksLikeInstalledRooBrowserPath(binaryPath: string): boolean {
  const normalized = normalize(binaryPath)
  if (!normalized) return false
  if (/(^|\/)applications\/roo\.app(\/|$)/.test(normalized)) return true
  if (/(^|\/)program files\/roo(\/|$)/.test(normalized)) return true
  if (
    /(^|\/)(?:%localappdata%|appdata\/local)\/programs\/roo(\/|$)/.test(
      normalized,
    )
  ) {
    return true
  }
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const prefix = normalize(`${localAppData}/Programs/Roo`)
    if (
      normalized === prefix ||
      normalized.startsWith(`${prefix}/`) ||
      normalized.includes(`/${prefix}/`)
    ) {
      return true
    }
  }
  return false
}

function symlinkPointsToInstalledRoo(binaryPath: string): boolean {
  try {
    if (looksLikeInstalledRooBrowserPath(realpathSync(binaryPath))) return true
  } catch {
    // A path that does not exist can still be a link whose text names Roo.
  }
  let current = resolve(binaryPath)
  for (let depth = 0; depth < 10; depth++) {
    let target: string
    try {
      if (!lstatSync(current).isSymbolicLink()) return false
      target = readlinkSync(current)
    } catch {
      return false
    }
    current = isAbsolute(target) ? target : resolve(dirname(current), target)
    if (looksLikeInstalledRooBrowserPath(current)) return true
  }
  return false
}

/** Whether a binary path points at an installed Roo app (also via a symlink). */
export function isInstalledRooBrowserPath(binaryPath: string): boolean {
  return (
    looksLikeInstalledRooBrowserPath(binaryPath) ||
    symlinkPointsToInstalledRoo(binaryPath)
  )
}

function looksLikeInstalledRooDataPath(value: string): boolean {
  const normalized = normalize(value)
  if (!normalized) return false
  if (/(^|\/)(?:\.roo(?:-dev)?|\.browseros(?:-dev)?)(\/|$)/.test(normalized)) {
    return true
  }
  if (/(^|\/)library\/application support\/roo(\/|$)/.test(normalized)) {
    return true
  }
  if (
    /(^|\/)(?:%appdata%|%localappdata%|appdata\/local|appdata\/roaming)\/roo(\/|$)/.test(
      normalized,
    )
  ) {
    return true
  }
  for (const dir of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
    if (!dir) continue
    const prefix = normalize(`${dir}/Roo`)
    if (
      normalized === prefix ||
      normalized.startsWith(`${prefix}/`) ||
      normalized.includes(`/${prefix}/`)
    ) {
      return true
    }
  }
  return false
}

/** Whether a folder is the installed Roo's data or profile folder. */
export function isInstalledRooDataPath(value: string): boolean {
  if (looksLikeInstalledRooDataPath(value)) return true
  try {
    return looksLikeInstalledRooDataPath(realpathSync(value))
  } catch {
    return false
  }
}

/** Whether a process command line belongs to a test-started Roo process. */
export function isTestProcessCommand(command: string): boolean {
  return /--user-data-dir=\S*(?:roo-test-|roo-concurrency-it-)|\broo-server-config-/.test(
    command,
  )
}

export function allowInstalledBrowserForTests(): boolean {
  const value = process.env[ALLOW_INSTALLED_BROWSER_ENV]
  return value === '1' || value?.toLowerCase() === 'true'
}

/**
 * The browser binary for an opt-in browser test, or the one clear line saying
 * why the test is skipped. Never falls back to the installed Roo.
 */
export function resolveTestBrowserBinary(): {
  binary?: string
  skipReason?: string
} {
  const raw = readEnv('ROO_BINARY')?.trim()
  if (!raw) {
    return {
      skipReason:
        'Skipping browser-backed tests: ROO_BINARY is not set to a separate test copy of the browser (the installed Roo is never started).',
    }
  }
  if (isInstalledRooBrowserPath(raw) && !allowInstalledBrowserForTests()) {
    return {
      skipReason: `Refusing to run browser-backed tests with the installed Roo binary at ${raw}. Set ROO_BINARY to a separate test copy, or set ${ALLOW_INSTALLED_BROWSER_ENV}=1 to allow it.`,
    }
  }
  return { binary: raw }
}

/** Throws before anything starts when no safe test browser is configured. */
export function requireTestBrowserBinary(): string {
  const resolved = resolveTestBrowserBinary()
  if (!resolved.binary) throw new Error(resolved.skipReason)
  return resolved.binary
}

/** Throws before a test starts the installed Roo binary. */
export function assertSafeTestBrowserBinary(binaryPath: string): void {
  if (!isInstalledRooBrowserPath(binaryPath)) return
  if (allowInstalledBrowserForTests()) return
  throw new Error(
    `Refusing to start the installed Roo browser at ${binaryPath}. Set ROO_BINARY to a separate test copy, or set ${ALLOW_INSTALLED_BROWSER_ENV}=1 to allow it.`,
  )
}

/** Throws before a test uses or kills an installed Roo default port. */
export function assertSafeTestPort(port: number, label = 'port'): void {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid ${label}: ${port}`)
  }
  if (INSTALLED_ROO_PORTS.has(port)) {
    throw new Error(
      `Refusing to use ${label} ${port} in tests: it is a default port of the installed Roo.`,
    )
  }
}

/** Throws before a test uses the installed Roo's data or profile folder. */
export function assertSafeTestProfilePath(path: string): void {
  if (!isInstalledRooDataPath(path)) return
  throw new Error(
    `Refusing to use the installed Roo data/profile folder in tests: ${path}. Use a throwaway folder instead.`,
  )
}
