/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Pointer } from 'bun:ffi'

/** FOLDERID_Downloads, {374DE290-123F-4565-9164-39C4925E467B}. */
const FOLDERID_DOWNLOADS = new Uint8Array([
  0x90, 0xe2, 0x4d, 0x37, 0x3f, 0x12, 0x65, 0x45, 0x91, 0x64, 0x39, 0xc4, 0x92,
  0x5e, 0x46, 0x7b,
])
/** Return the path without checking that the folder is there, or creating it. */
const KF_FLAG_DONT_VERIFY = 0x4000

/**
 * Where Windows keeps the user's Downloads folder, which they can move in its
 * properties ("Location"). Only asks; undefined when Windows does not answer.
 */
export async function readWindowsDownloadsDir(): Promise<string | undefined> {
  try {
    const { dlopen, read } = await import('bun:ffi')
    const shell = dlopen('shell32.dll', {
      SHGetKnownFolderPath: {
        args: ['ptr', 'u32', 'ptr', 'ptr'],
        returns: 'i32',
      },
    })
    const ole = dlopen('ole32.dll', {
      CoTaskMemFree: { args: ['ptr'], returns: 'void' },
    })
    try {
      const out = new BigUint64Array(1)
      const status = shell.symbols.SHGetKnownFolderPath(
        FOLDERID_DOWNLOADS,
        KF_FLAG_DONT_VERIFY,
        null,
        out,
      )
      // A Windows user-space address fits a JS number exactly.
      const text = Number(out[0]) as Pointer
      let path = ''
      if (status === 0 && text) {
        for (let at = 0; ; at += 2) {
          const unit = read.u16(text, at)
          if (unit === 0) break
          path += String.fromCharCode(unit)
        }
      }
      ole.symbols.CoTaskMemFree(text || null)
      return path || undefined
    } finally {
      shell.close()
      ole.close()
    }
  } catch {
    return undefined
  }
}
