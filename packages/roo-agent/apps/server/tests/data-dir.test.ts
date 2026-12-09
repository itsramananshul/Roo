/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PATHS } from '@roo/shared/constants/paths'
import {
  ensureDataDir,
  getCacheDir,
  getDataDir,
  getDbPath,
  getSessionsDir,
  getToolOutputDir,
  logDevelopmentDataDir,
  migrateLegacyDataDir,
  TOOL_OUTPUT_DIR_MODE,
  writeToolOutputFile,
} from '../src/lib/data-dir'
import { logger } from '../src/lib/logger'

// These tests only ever point the server at temp directories through ROO_DIR.
// The default-location logic (~/.roo, ~/.browseros fallback) is covered with
// an explicit temp home in packages/shared/src/data-dir.test.ts.
describe('server data directory', () => {
  const originalNodeEnv = process.env.NODE_ENV
  const originalRooDir = process.env.ROO_DIR
  const originalLegacyDir = process.env.BROWSEROS_DIR

  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    delete process.env.ROO_DIR
    delete process.env.BROWSEROS_DIR
  })

  afterEach(() => {
    for (const [key, value] of [
      ['NODE_ENV', originalNodeEnv],
      ['ROO_DIR', originalRooDir],
      ['BROWSEROS_DIR', originalLegacyDir],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('uses ROO_DIR, or the legacy BROWSEROS_DIR, as the data directory', () => {
    process.env.BROWSEROS_DIR = '/tmp/roo-legacy-dir'
    expect(getDataDir()).toBe('/tmp/roo-legacy-dir')
    process.env.ROO_DIR = '/tmp/roo-dir'
    expect(getDataDir()).toBe('/tmp/roo-dir')
    expect(getCacheDir()).toBe(join('/tmp/roo-dir', 'cache'))
    expect(getDbPath()).toBe(
      join('/tmp/roo-dir', PATHS.DB_DIR_NAME, PATHS.DB_FILE_NAME),
    )
  })

  it('logs the resolved development directory path', () => {
    process.env.NODE_ENV = 'development'
    process.env.ROO_DIR = '/tmp/roo-dev-dir'
    const originalInfo = logger.info
    const info = mock(() => {})
    logger.info = info

    try {
      logDevelopmentDataDir()

      expect(info).toHaveBeenCalledWith(
        'Using development Roo data directory: /tmp/roo-dev-dir',
      )
    } finally {
      logger.info = originalInfo
    }
  })

  it('does not log a development directory outside development', () => {
    const originalInfo = logger.info
    const info = mock(() => {})
    logger.info = info

    try {
      logDevelopmentDataDir()

      expect(info).not.toHaveBeenCalled()
    } finally {
      logger.info = originalInfo
    }
  })

  it('renames browseros.sqlite to roo.sqlite inside ROO_DIR at startup', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'roo-data-dir-test-'))
    process.env.ROO_DIR = dataDir

    try {
      mkdirSync(join(dataDir, 'db'))
      writeFileSync(join(dataDir, 'db', 'browseros.sqlite'), 'main')
      expect(getDbPath()).toBe(join(dataDir, 'db', 'browseros.sqlite'))

      migrateLegacyDataDir()

      expect(getDbPath()).toBe(join(dataDir, 'db', 'roo.sqlite'))
      expect(existsSync(join(dataDir, 'db', 'browseros.sqlite'))).toBe(false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('creates only the startup-owned directories during startup setup', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'roo-data-dir-test-'))
    process.env.ROO_DIR = dataDir

    try {
      await ensureDataDir()

      expect(existsSync(getSessionsDir())).toBe(true)
      expect(existsSync(join(dataDir, 'tool-output'))).toBe(true)
      expect(existsSync(join(dataDir, 'cache', 'vm'))).toBe(false)
      expect(existsSync(join(dataDir, 'vm'))).toBe(false)
      expect(existsSync(join(dataDir, 'lazy-monitoring'))).toBe(false)
      expect(existsSync(join(dataDir, 'lazy-monitoring', 'runs'))).toBe(false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('locks down the tool output directory permissions', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'roo-data-dir-test-'))
    process.env.ROO_DIR = dataDir

    try {
      const rawOutputDir = join(dataDir, 'tool-output')
      const createdOutputDir = await getToolOutputDir()
      expect(createdOutputDir).toBe(realpathSync(rawOutputDir))
      if (process.platform !== 'win32') {
        chmodSync(rawOutputDir, 0o777)
      }

      const outputDir = await getToolOutputDir()

      expect(outputDir).toBe(realpathSync(rawOutputDir))
      if (process.platform !== 'win32') {
        expect(statSync(outputDir).mode & 0o777).toBe(TOOL_OUTPUT_DIR_MODE)
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('does not overwrite existing generated tool output files', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'roo-data-dir-test-'))
    process.env.ROO_DIR = dataDir

    try {
      const outputDir = await getToolOutputDir()
      const outputPath = join(outputDir, 'existing.txt')
      writeFileSync(outputPath, 'original')

      await expect(
        writeToolOutputFile(outputPath, 'replacement'),
      ).rejects.toThrow('EEXIST')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
