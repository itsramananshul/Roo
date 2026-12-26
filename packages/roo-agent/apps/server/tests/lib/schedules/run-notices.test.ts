import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import { addRunNotice } from '../../../src/lib/schedules/run-notices'
import {
  dbScheduledJobRunStore,
  MAX_RUNS_PER_JOB,
} from '../../../src/lib/schedules/run-store'
import { dbScheduledJobStore } from '../../../src/lib/schedules/schedule-store'

const NOTICE = '**Roo downloaded `setup.exe`.** It\'s a "program".'

describe('addRunNotice', () => {
  let dir: string
  const open = () => initializeDb({ dbPath: join(dir, 'roo.sqlite') })

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-run-notices-'))
    open()
    for (const id of ['job-1', 'job-2']) {
      await dbScheduledJobStore.upsert({
        id,
        name: id,
        query: 'get the installer',
        scheduleType: 'daily',
      })
    }
  })

  afterEach(() => {
    closeDb()
    rmSync(dir, { recursive: true, force: true })
  })

  const save = (id: string, overrides: Record<string, unknown> = {}) =>
    dbScheduledJobRunStore.upsert({
      id,
      jobId: 'job-1',
      conversationId: `chat-of-${id}`,
      status: 'completed',
      startedAt: 1000,
      completedAt: 2000,
      result: 'the report',
      ...overrides,
    })
  const noticesOf = async (id: string) =>
    (await dbScheduledJobRunStore.get(id))?.notices

  it('tells that run only, and changes nothing else about it', async () => {
    const before = await save('run-1')
    await save('run-2')
    await save('run-3', { jobId: 'job-2' })

    expect(await addRunNotice('chat-of-run-1', NOTICE)).toBe(true)

    expect(await dbScheduledJobRunStore.get('run-1')).toEqual({
      ...before,
      notices: [NOTICE],
    })
    expect(await noticesOf('run-2')).toBeNull()
    expect(await noticesOf('run-3')).toBeNull()
  })

  it.each([
    ['failed', 'Cancelled by user'],
    ['running', null],
  ])('tells a %s run too', async (status, result) => {
    await save('run-1', { status, result })
    await addRunNotice('chat-of-run-1', NOTICE)
    expect(await dbScheduledJobRunStore.get('run-1')).toMatchObject({
      status,
      result,
      notices: [NOTICE],
    })
  })

  it('keeps them in order, also when several come at once', async () => {
    await save('run-1')
    const files = ['a', 'b', 'c', 'd']
    await Promise.all(files.map((file) => addRunNotice('chat-of-run-1', file)))
    expect(await noticesOf('run-1')).toEqual(files)
  })

  it('outlives what the app writes later, and a restart', async () => {
    const readBefore = await save('run-1', { status: 'running', result: null })
    await addRunNotice('chat-of-run-1', NOTICE)
    // The end of the run, and a row somebody read before the notice.
    await save('run-1')
    await dbScheduledJobRunStore.upsert(readBefore)
    closeDb()
    open()
    expect(await noticesOf('run-1')).toEqual([NOTICE])
  })

  it('brings no run back that was deleted or cut from the history', async () => {
    await save('run-1')
    await dbScheduledJobRunStore.remove('run-1')
    expect(await addRunNotice('chat-of-run-1', NOTICE)).toBe(false)
    expect(await dbScheduledJobRunStore.get('run-1')).toBeNull()

    for (let i = 0; i <= MAX_RUNS_PER_JOB; i++) {
      await save(`cut-${i}`, { startedAt: 1000 + i })
    }
    await dbScheduledJobRunStore.prune('job-1')
    expect(await addRunNotice('chat-of-cut-0', NOTICE)).toBe(false)
    expect(await dbScheduledJobRunStore.get('cut-0')).toBeNull()

    await dbScheduledJobStore.remove('job-1')
    expect(await addRunNotice('chat-of-cut-1', NOTICE)).toBe(false)
  })
})
