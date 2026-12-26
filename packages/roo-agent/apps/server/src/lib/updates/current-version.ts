/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Works out which Roo is running and where its app bundle lives.
 *
 * `current` is resolved in this order:
 *   1. CFBundleShortVersionString of the running Roo.app (macOS), when the
 *      packaging stamps it. It describes the bundle an update replaces, so it
 *      is the most faithful answer.
 *   2. The server's compiled VERSION (apps/server/package.json, stamped by the
 *      build as __ROO_VERSION__). Today's packaging ships a server built
 *      from the same version it releases, so this matches the release tag.
 *   3. Unknown. A dev build (`0.0.0-dev`) is never reported as a release.
 * The sidecar's `instance.browseros_version` is deliberately not used: the
 * launcher writes it as a literal that can drift from what is installed.
 */

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { parseVersion } from './version-compare'

export type CurrentVersionSource = 'bundle' | 'server' | 'unknown'

export interface CurrentVersion {
  version: string | null
  source: CurrentVersionSource
}

/**
 * Returns the outermost `*.app` directory containing `path`, or null. The
 * outermost one matters: Roo.app nests Browser.app inside its Resources, and
 * replacing only the inner bundle would leave the launcher and server stale.
 * Roo can also run from the Roo.app.previous of an update that was cut off;
 * the app to update is still Roo.app then.
 */
export function findOutermostAppBundle(path: string): string | null {
  let current = resolve(path)
  let found: string | null = null
  while (true) {
    if (/\.app(\.previous)?$/.test(basename(current))) {
      found = current.replace(/\.previous$/, '')
    }
    const parent = dirname(current)
    if (parent === current) return found
    current = parent
  }
}

/**
 * Locates the running Roo bundle. ROO_APP_BUNDLE_PATH overrides detection;
 * otherwise the server's resources dir (always inside the bundle in a
 * packaged build) and then the executable path are searched.
 */
export function detectRunningAppBundle(options: {
  resourcesDir?: string
  execPath?: string
  env?: NodeJS.ProcessEnv
}): string | null {
  const env = options.env ?? process.env
  const override = env.ROO_APP_BUNDLE_PATH?.trim()
  if (override) return resolve(override)
  for (const candidate of [options.resourcesDir, options.execPath]) {
    if (!candidate) continue
    const bundle = findOutermostAppBundle(candidate)
    if (bundle) return bundle
  }
  return null
}

/** Reads one string key from an XML Info.plist without spawning plutil. */
export function readPlistString(plistXml: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `<key>\\s*${escaped}\\s*</key>\\s*<string>([^<]*)</string>`,
  ).exec(plistXml)
  return match?.[1]?.trim() || null
}

export function readBundleVersion(bundlePath: string): string | null {
  const plistPath = `${bundlePath}/Contents/Info.plist`
  if (!existsSync(plistPath)) return null
  try {
    const xml = readFileSync(plistPath, 'utf8')
    const version = readPlistString(xml, 'CFBundleShortVersionString')
    return parseVersion(version)?.normalized ?? null
  } catch {
    return null
  }
}

const DEV_VERSION = '0.0.0-dev'

export function resolveCurrentVersion(options: {
  bundlePath: string | null
  serverVersion: string | null | undefined
}): CurrentVersion {
  if (options.bundlePath) {
    const bundleVersion = readBundleVersion(options.bundlePath)
    if (bundleVersion) return { version: bundleVersion, source: 'bundle' }
  }
  const server = options.serverVersion?.trim()
  if (server && server !== DEV_VERSION) {
    const parsed = parseVersion(server)
    if (parsed) return { version: parsed.normalized, source: 'server' }
  }
  return { version: null, source: 'unknown' }
}
