/**
 * @license
 * Copyright 2026 Roo contributors
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  playbookScope,
  type RecordingScope,
  scheduleScope,
} from '../../../src/lib/action-cache/action-cache-recorder'
import { dbActionCacheStore } from '../../../src/lib/action-cache/action-cache-store'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { dbPlaybookStore } from '../../../src/lib/playbooks/playbook-store'
import { dbScheduledJobStore } from '../../../src/lib/schedules/schedule-store'

describe('recorded steps of something the user deleted', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'roo-deleted-owner-'))
    initializeDb({ dbPath: join(dir, 'roo.sqlite') })
  })

  afterEach(async () => {
    closeDb()
    await rm(dir, { recursive: true, force: true })
  })

  const record = ({ scope, version }: RecordingScope) =>
    dbActionCacheStore.replaceScope(scope, version, [
      { kind: 'type', value: '12 Elm Street' },
    ])
  const kept = async ({ scope, version }: RecordingScope) =>
    (await dbActionCacheStore.entries(scope, version)).length

  const job = (id: string, query: string) => ({
    id,
    name: id,
    query,
    scheduleType: 'daily' as const,
    scheduleTime: '09:00',
    enabled: true,
  })

  it('go with a playbook', async () => {
    const playbook = await dbPlaybookStore.create({
      name: 'Order lunch',
      kind: 'skill',
      steps: '1. Type the address',
    })
    const scope = playbookScope(playbook.id, playbook.steps)
    await record(scope)
    expect(await dbPlaybookStore.delete(playbook.id)).toBe(true)
    expect(await kept(scope)).toBe(0)
  })

  it('go with the last scheduled task that has that text', async () => {
    const scope = scheduleScope('Order lunch')
    await dbScheduledJobStore.upsert(job('a', 'Order lunch'))
    await dbScheduledJobStore.upsert(job('b', 'Order lunch'))
    await record(scope)

    await dbScheduledJobStore.remove('a')
    expect(await kept(scope)).toBe(1)
    await dbScheduledJobStore.upsert(job('b', 'Order dinner'))
    expect(await kept(scope)).toBe(0)

    const dinner = scheduleScope('Order dinner')
    await record(dinner)
    await dbScheduledJobStore.upsert({
      ...job('b', 'Order dinner'),
      enabled: false,
    })
    expect(await kept(dinner)).toBe(1)
    await dbScheduledJobStore.remove('b')
    expect(await kept(dinner)).toBe(0)
  })
})
