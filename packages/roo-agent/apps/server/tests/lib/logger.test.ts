/**
 * @license
 * Copyright 2025 BrowserOS
 */

import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isDestinationFailure,
  logger,
  shouldRotateLog,
} from '../../src/lib/logger'

const DAY_MS = 24 * 60 * 60 * 1000
const MB = 1024 * 1024

describe('shouldRotateLog', () => {
  it('rotates a log older than the max age', () => {
    expect(shouldRotateLog(1 * MB, 0, DAY_MS + 1)).toBe(true)
  })

  it('rotates a log larger than the size cap', () => {
    const now = 1_000_000
    expect(shouldRotateLog(60 * MB, now, now)).toBe(true)
  })

  it('leaves a small, recent log alone', () => {
    const now = 1_000_000
    expect(shouldRotateLog(1 * MB, now, now)).toBe(false)
  })

  it('does not rotate exactly at the age boundary', () => {
    expect(shouldRotateLog(1 * MB, 0, DAY_MS)).toBe(false)
  })
})

describe('which write errors mean the file destination is broken', () => {
  it('keeps the logger for a payload error but drops it for the stream', () => {
    expect(isDestinationFailure(new Error('cannot serialize'))).toBe(false)
    expect(isDestinationFailure(new RangeError('fd out of range'))).toBe(true)
    expect(
      isDestinationFailure(
        Object.assign(new Error('write'), { code: 'ENOSPC' }),
      ),
    ).toBe(true)
    expect(isDestinationFailure(new Error('SonicBoom destroyed'))).toBe(true)
  })
})

describe('a log file that cannot be opened', () => {
  it('keeps logging instead of throwing on the next call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-log-unwritable-'))
    const file = join(dir, 'roo-server.log')
    writeFileSync(file, 'old log')
    chmodSync(file, 0o444)
    try {
      logger.setLogFile(dir)
      await Bun.sleep(100)
      expect(() => logger.info('still logging')).not.toThrow()
      expect(() => {
        for (let index = 0; index < 5; index += 1) {
          logger.info('a line', { pad: 'x'.repeat(100) })
        }
      }).not.toThrow()
    } finally {
      chmodSync(file, 0o644)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
