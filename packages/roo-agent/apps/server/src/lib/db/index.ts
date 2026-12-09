/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import {
  type DbHandle,
  type OpenDbOptions,
  openRooDatabase,
  type RooDatabase,
} from './client'

let handle: DbHandle | null = null

/** Initializes the process-wide Roo database handle used by server services. */
export function initializeDb(options: OpenDbOptions): DbHandle {
  if (!handle) {
    handle = openRooDatabase(options)
  }
  return handle
}

export function getDbHandle(): DbHandle {
  if (!handle) {
    throw new Error('Database not initialized. Call initializeDb() first.')
  }
  return handle
}

export function getDb(): RooDatabase {
  return getDbHandle().db
}

export function closeDb(): void {
  if (handle) {
    handle.sqlite.close()
    handle = null
  }
}

export type { DbHandle, OpenDbOptions, RooDatabase }
