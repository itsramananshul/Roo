/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Reads a Chromium browser's "<Name> Safe Storage" secret from the login
 * Keychain with /usr/bin/security. macOS asks the user once per browser
 * (Allow / Always Allow); a missing item fails without a prompt. The secret
 * is returned to the caller only and never logged.
 */

import { IMPORT_LIMITS } from './browsers'

/** Resolves the secret, or null when the item is missing or access is denied. */
export type KeychainReader = (service: string) => Promise<string | null>

export const readKeychainSecret: KeychainReader = async (service) => {
  const proc = Bun.spawn(
    ['/usr/bin/security', 'find-generic-password', '-w', '-s', service],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' },
  )
  const timer = setTimeout(() => proc.kill(), IMPORT_LIMITS.KEYCHAIN_TIMEOUT_MS)
  try {
    const [output, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ])
    if (code !== 0) return null
    const secret = output.replace(/\r?\n$/, '')
    return secret || null
  } finally {
    clearTimeout(timer)
  }
}
