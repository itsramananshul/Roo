/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activeGoal,
  clearGoal,
  finishGoal,
  pauseGoal,
  resumeGoal,
  setGoal,
} from '../../src/agent/goals'
import { closeDb, getDb, initializeDb } from '../../src/lib/db'
import { conversationGoals } from '../../src/lib/db/schema'

describe('a goal set in an incognito window', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'goals-'))
    initializeDb({ dbPath: join(dir, 'test.sqlite') })
  })
  afterEach(() => {
    closeDb()
    rmSync(dir, { recursive: true, force: true })
  })

  const savedGoals = async () => {
    await Bun.sleep(5)
    return getDb().select().from(conversationGoals)
  }

  it('works but is never written to disk', async () => {
    const id = crypto.randomUUID()
    setGoal(id, 'plan the surprise party', { persist: false })
    expect(activeGoal(id)?.text).toBe('plan the surprise party')
    pauseGoal(id)
    resumeGoal(id)
    finishGoal(id, 'complete', 'party planned')
    expect(await savedGoals()).toEqual([])
    clearGoal(id)
  })

  it('is written for an ordinary chat', async () => {
    const id = crypto.randomUUID()
    setGoal(id, 'export invoices')
    expect(await savedGoals()).toHaveLength(1)
    clearGoal(id)
  })
})
