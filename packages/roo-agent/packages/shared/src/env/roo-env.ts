/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Roo's environment variables use the ROO_ prefix. Releases before the rename
 * used BROWSEROS_, and existing launch scripts and .env files still set those
 * names, so for one release every read falls back to the old name. Remove the
 * fallback (LEGACY_ENV_PREFIX and its callers) in the release after.
 */

export const ENV_PREFIX = 'ROO_'
export const LEGACY_ENV_PREFIX = 'BROWSEROS_'

type EnvSource = Record<string, string | undefined>

/** Returns the pre-rename name of a ROO_ variable, or undefined for others. */
export function legacyEnvKey(key: string): string | undefined {
  if (!key.startsWith(ENV_PREFIX)) return undefined
  return `${LEGACY_ENV_PREFIX}${key.slice(ENV_PREFIX.length)}`
}

/**
 * Reads a ROO_ variable, falling back to its BROWSEROS_ name when the new one
 * is not set. A new name set to an empty string still wins: it is an explicit
 * value, not an absence.
 */
export function readEnv(
  key: string,
  env: EnvSource = process.env,
): string | undefined {
  const value = env[key]
  if (value !== undefined) return value
  const legacy = legacyEnvKey(key)
  return legacy === undefined ? undefined : env[legacy]
}

/**
 * Copies every BROWSEROS_ value to its ROO_ name when the ROO_ name is absent,
 * so a loaded .env file or environment written for the old names keeps working.
 * Returns a new object; the input is not changed.
 */
export function withLegacyEnvAliases(
  values: Record<string, string>,
): Record<string, string> {
  const result = { ...values }
  for (const [key, value] of Object.entries(values)) {
    if (!key.startsWith(LEGACY_ENV_PREFIX)) continue
    const current = `${ENV_PREFIX}${key.slice(LEGACY_ENV_PREFIX.length)}`
    if (result[current] === undefined) result[current] = value
  }
  return result
}
