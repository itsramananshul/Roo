/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BROWSER_STATE_DIR_ENV } from '@roo/shared/constants/browser-interface'
import { isInstalledRooDataPath } from './test-safety'

process.env.NODE_ENV = 'test'

if (!process.env.ROO_DIR || isInstalledRooDataPath(process.env.ROO_DIR)) {
  process.env.ROO_DIR = mkdtempSync(join(tmpdir(), 'roo-server-test-home-'))
}
// A browser launched by the tests inherits this env; point its own state dir
// at the same temp dir so it never falls back to ~/.browseros.
process.env[BROWSER_STATE_DIR_ENV] = process.env.ROO_DIR

const portBase = 36000 + (process.pid % 1000) * 20

if (!process.env.ROO_TEST_CDP_PORT) {
  process.env.ROO_TEST_CDP_PORT = String(portBase)
}
if (!process.env.ROO_TEST_SERVER_PORT) {
  process.env.ROO_TEST_SERVER_PORT = String(portBase + 1)
}
if (!process.env.ROO_TEST_EXTENSION_PORT) {
  process.env.ROO_TEST_EXTENSION_PORT = String(portBase + 2)
}
