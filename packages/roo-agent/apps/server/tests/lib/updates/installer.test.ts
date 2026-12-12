/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  logSpawnError,
  spawnDetached,
  spawnHiddenRelay,
} from '../../../src/lib/updates/installer'

/**
 * A helper that cannot start reports it as an 'error' event. Without a
 * listener Node rethrows that event and the whole server goes down.
 */
describe('install helper spawners', () => {
  it('handles a spawn error instead of rethrowing it', () => {
    const child = new EventEmitter()
    logSpawnError(child)
    expect(() =>
      child.emit('error', new Error('spawn powershell.exe ENOENT')),
    ).not.toThrow()
  })

  for (const [name, spawner] of [
    ['detached', spawnDetached],
    ['hidden relay', spawnHiddenRelay],
  ] as const) {
    it(`survives a missing program (${name})`, async () => {
      expect(() =>
        spawner('/nonexistent/roo-install-helper', [], {}),
      ).not.toThrow()
      // The spawn failure arrives asynchronously as the 'error' event.
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
  }
})
