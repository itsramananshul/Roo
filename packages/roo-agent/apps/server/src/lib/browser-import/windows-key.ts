/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * The key a Chromium browser on Windows encrypts saved passwords with: Local
 * State's `os_crypt.encrypted_key`, base64 of "DPAPI" plus a blob sealed for
 * the signed-in Windows user. Windows PowerShell unseals it with
 * ProtectedData (DPAPI, CurrentUser), so only this user's processes can, and
 * nothing is shown or asked. The key is returned to the caller only and never
 * logged or written anywhere.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { IMPORT_LIMITS } from './browsers'

/** Unseals a DPAPI blob for the current user; null when Windows refuses. */
export type DpapiUnprotect = (sealed: Buffer) => Promise<Buffer | null>

const DPAPI_PREFIX = 'DPAPI'
const KEY_BYTES = 32

const UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$sealed = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
  '$plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))',
].join('; ')

export const unprotectWithDpapi: DpapiUnprotect = async (sealed) => {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const powershell = join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const proc = Bun.spawn(
    [
      powershell,
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      UNPROTECT_SCRIPT,
    ],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', windowsHide: true },
  )
  const timer = setTimeout(() => proc.kill(), IMPORT_LIMITS.KEYCHAIN_TIMEOUT_MS)
  try {
    proc.stdin.write(sealed.toString('base64'))
    await proc.stdin.end()
    const [output, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ])
    if (code !== 0) return null
    const plain = Buffer.from(output.trim(), 'base64')
    return plain.length > 0 ? plain : null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Reads and unseals the browser's password key from `<root>/Local State`.
 * Null when there is no key, it isn't a DPAPI key, or Windows won't unseal it.
 */
export async function readWindowsChromiumKey(
  root: string,
  unprotect: DpapiUnprotect,
): Promise<Buffer | null> {
  let encoded: unknown
  try {
    const state = JSON.parse(await readFile(join(root, 'Local State'), 'utf8'))
    encoded = (state as { os_crypt?: { encrypted_key?: unknown } }).os_crypt
      ?.encrypted_key
  } catch {
    return null
  }
  if (typeof encoded !== 'string' || !encoded) return null
  const raw = Buffer.from(encoded, 'base64')
  if (
    raw.subarray(0, DPAPI_PREFIX.length).toString('latin1') !== DPAPI_PREFIX
  ) {
    return null
  }
  const key = await unprotect(raw.subarray(DPAPI_PREFIX.length))
  return key && key.length === KEY_BYTES ? key : null
}
