/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { dlopen, FFIType } from 'bun:ffi'
import { closeSync, openSync } from 'node:fs'

/** lockf(3): report whether another process holds a lock on the range. */
const F_TEST = 3
const WHOLE_FILE = 0n

/**
 * True when another process has the database open, or when that can't be told.
 *
 * macOS lets an open file be moved, and the other Roo would keep writing to it
 * under its new name. SQLite holds a shared lock for as long as it has a
 * database open, so asking for that lock shows it. Windows refuses to move an
 * open file by itself, so there the move is the test.
 */
export function isOpenElsewhere(dbPath: string): boolean {
  if (process.platform === 'win32') return false
  let file: number | undefined
  try {
    file = openSync(dbPath, 'r')
    const library = dlopen(
      process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6',
      {
        lockf: {
          args: [FFIType.i32, FFIType.i32, FFIType.i64],
          returns: FFIType.i32,
        },
      },
    )
    const answer = library.symbols.lockf(file, F_TEST, WHOLE_FILE)
    library.close()
    return answer !== 0
  } catch {
    return true
  } finally {
    if (file !== undefined) closeSync(file)
  }
}
