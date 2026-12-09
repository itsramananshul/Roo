/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Centralized file system paths.
 */

export const PATHS = {
  DEFAULT_EXECUTION_DIR: process.cwd(),
  DATA_DIR_NAME: '.roo',
  DEV_DATA_DIR_NAME: '.roo-dev',
  /** Pre-rename data directory names; migrated to the names above on startup. */
  LEGACY_DATA_DIR_NAME: '.browseros',
  LEGACY_DEV_DATA_DIR_NAME: '.browseros-dev',
  CACHE_DIR_NAME: 'cache',
  DB_DIR_NAME: 'db',
  DB_FILE_NAME: 'roo.sqlite',
  /** Pre-rename database file name; migrated to DB_FILE_NAME on startup. */
  LEGACY_DB_FILE_NAME: 'browseros.sqlite',
  SESSIONS_DIR_NAME: 'sessions',
  TOOL_OUTPUT_DIR_NAME: 'tool-output',
  SOUL_FILE_NAME: 'SOUL.md',
  SERVER_CONFIG_FILE_NAME: 'server.json',
  SESSION_RETENTION_DAYS: 30,
  /** The browser bundle inside an installed Roo.app (macOS). */
  DEFAULT_BROWSER_APP: '/Applications/Roo.app/Contents/Resources/Browser.app',
  /** Its executable, as renamed by packaging/macos/tools/rebrand-browser.py. */
  DEFAULT_BROWSER_BINARY:
    '/Applications/Roo.app/Contents/Resources/Browser.app/Contents/MacOS/Roo Navigator',
} as const
