import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, initializeDb } from '../../../src/lib/db'
import {
  dbScheduledJobRunStore,
  MAX_RUNS_PER_JOB,
  UnknownJobError,
} from '../../../src/lib/schedules/run-store'
import { dbScheduledJobStore } from '../../../src/lib/schedules/schedule-store'

const JOB_ID = 'job-1'
const RUN_ID = 'run-1'

function baseJob() {
  return {
    id: JOB_ID,
    name: 'Morning digest',
    query: 'summarise my inbox',
    scheduleType: 'daily' as const,
  }
}

function baseRun(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    jobId: JOB_ID,
    status: 'completed' as const,
    startedAt: 1000,
    ...overrides,
  }
}

describe('dbScheduledJobStore.adopt', () => {
  test('gives a job a home once, without counting as an edit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-jobs-test-'))
    try {
      initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
      const { updatedAt } = await dbScheduledJobStore.upsert(baseJob())
      await Bun.sleep(5)
      await dbScheduledJobStore.adopt(JOB_ID, 'first')
      await dbScheduledJobStore.adopt(JOB_ID, 'second')
      const expected = { homeProfileId: 'first', updatedAt }
      expect(await dbScheduledJobStore.get(JOB_ID)).toMatchObject(expected)
      // A write that does not name a profile, such as the last run time.
      await dbScheduledJobStore.upsert({ ...baseJob(), lastRunAt: 5 })
      expect((await dbScheduledJobStore.get(JOB_ID))?.homeProfileId).toBe(
        'first',
      )
      // Newer than any time that passed, so it is not caught up as missed.
      await dbScheduledJobStore.recordSkip(JOB_ID, updatedAt + 60_000)
      expect(await dbScheduledJobStore.get(JOB_ID)).toMatchObject({
        name: 'Morning digest',
        lastRunAt: 5,
        updatedAt: updatedAt + 60_000,
      })
    } finally {
      closeDb()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('dbScheduledJobStore.setDaysRun', () => {
  test('keeps the days of a job until its time changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roo-jobs-test-'))
    try {
      initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
      const daysRun = [{ day: '2026-06-10', at: 5 }]
      const daily = { ...baseJob(), scheduleTime: '14:00' }
      const { updatedAt } = await dbScheduledJobStore.upsert(daily)
      await Bun.sleep(5)
      await dbScheduledJobStore.setDaysRun(JOB_ID, daysRun)
      expect(await dbScheduledJobStore.get(JOB_ID)).toMatchObject({
        daysRun,
        updatedAt,
      })
      await dbScheduledJobStore.upsert({ ...daily, lastRunAt: 5, name: 'New' })
      expect((await dbScheduledJobStore.get(JOB_ID))?.daysRun).toEqual(daysRun)
      await dbScheduledJobStore.upsert({ ...daily, scheduleTime: '16:00' })
      expect((await dbScheduledJobStore.get(JOB_ID))?.daysRun).toBeNull()
    } finally {
      closeDb()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('dbScheduledJobRunStore', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    closeDb()
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    )
    tempDirs.length = 0
  })

  async function useTempDbWithJob() {
    const dir = mkdtempSync(join(tmpdir(), 'roo-runs-test-'))
    tempDirs.push(dir)
    initializeDb({ dbPath: join(dir, 'db', 'roo.sqlite') })
    await dbScheduledJobStore.upsert(baseJob())
  }

  test('says so when the job of a run was deleted', async () => {
    await useTempDbWithJob()
    await dbScheduledJobRunStore.upsert(baseRun({ status: 'running' }))
    await dbScheduledJobStore.remove(JOB_ID)
    await expect(dbScheduledJobRunStore.upsert(baseRun())).rejects.toThrow(
      UnknownJobError,
    )
    // Anything else that goes wrong is not taken for that.
    closeDb()
    const other = await dbScheduledJobRunStore
      .upsert(baseRun())
      .catch((error) => error)
    expect(other).toBeInstanceOf(Error)
    expect(other).not.toBeInstanceOf(UnknownJobError)
  })

  test('round-trips a run including its tool calls', async () => {
    await useTempDbWithJob()
    const toolCalls = [
      {
        id: 'call-1',
        name: 'browser_navigate',
        input: { url: 'https://example.com' },
        output: { ok: true },
        timestamp: '2026-01-02T03:04:05.000Z',
      },
    ]

    await dbScheduledJobRunStore.upsert(baseRun({ toolCalls }))

    expect((await dbScheduledJobRunStore.get(RUN_ID))?.toolCalls).toEqual(
      toolCalls,
    )
  })

  // A run is written when it starts and again when it finishes, so the update
  // path is the ordinary one rather than an edge case.
  test('upsert moves a run from running to completed', async () => {
    await useTempDbWithJob()
    await dbScheduledJobRunStore.upsert(baseRun({ status: 'running' }))

    await dbScheduledJobRunStore.upsert(
      baseRun({ status: 'completed', completedAt: 2000, result: 'done' }),
    )

    const saved = await dbScheduledJobRunStore.get(RUN_ID)
    expect(saved).toMatchObject({
      status: 'completed',
      completedAt: 2000,
      result: 'done',
    })
    expect(await dbScheduledJobRunStore.list()).toHaveLength(1)
  })

  // Cascade, unlike the job to provider reference which is set null. A run
  // whose job is gone means nothing, and deleting a job already removed its
  // runs before this table existed.
  test('deleting a job removes its runs', async () => {
    await useTempDbWithJob()
    await dbScheduledJobRunStore.upsert(baseRun())

    await dbScheduledJobStore.remove(JOB_ID)

    expect(await dbScheduledJobRunStore.list()).toEqual([])
  })

  test('lists newest first', async () => {
    await useTempDbWithJob()
    await dbScheduledJobRunStore.upsert(baseRun({ id: 'old', startedAt: 1000 }))
    await dbScheduledJobRunStore.upsert(baseRun({ id: 'new', startedAt: 3000 }))

    expect((await dbScheduledJobRunStore.list()).map((r) => r.id)).toEqual([
      'new',
      'old',
    ])
  })

  // The extension applied this cap while it owned the history, so keeping it
  // is preserving behaviour rather than adding a policy.
  test('prune keeps the newest runs of a job and drops the rest', async () => {
    await useTempDbWithJob()
    for (let i = 0; i < MAX_RUNS_PER_JOB + 5; i += 1) {
      await dbScheduledJobRunStore.upsert(
        baseRun({ id: `run-${i}`, startedAt: 1000 + i }),
      )
    }

    const dropped = await dbScheduledJobRunStore.prune(JOB_ID)

    expect(dropped).toBe(5)
    const remaining = await dbScheduledJobRunStore.list()
    expect(remaining).toHaveLength(MAX_RUNS_PER_JOB)
    expect(remaining[0].startedAt).toBe(1000 + MAX_RUNS_PER_JOB + 4)
  })

  test('prune leaves a job under the cap alone', async () => {
    await useTempDbWithJob()
    await dbScheduledJobRunStore.upsert(baseRun())

    expect(await dbScheduledJobRunStore.prune(JOB_ID)).toBe(0)
    expect(await dbScheduledJobRunStore.list()).toHaveLength(1)
  })

  test('prune drops runs with times in the future before a new run', async () => {
    await useTempDbWithJob()
    const now = Date.now()
    for (let i = 0; i < MAX_RUNS_PER_JOB; i += 1) {
      await dbScheduledJobRunStore.upsert(
        baseRun({
          id: `future-${i}`,
          startedAt: now + 8 * 60 * 60 * 1000 + i * 5 * 60 * 1000,
        }),
      )
    }
    for (let i = 0; i < 20; i += 1) {
      await dbScheduledJobRunStore.upsert(
        baseRun({ id: `real-${i}`, startedAt: now - (20 - i) * 60 * 1000 }),
      )
      await dbScheduledJobRunStore.prune(JOB_ID)
      expect(await dbScheduledJobRunStore.get(`real-${i}`)).not.toBeNull()
    }

    const remaining = await dbScheduledJobRunStore.list()
    expect(remaining).toHaveLength(MAX_RUNS_PER_JOB)
    expect(remaining.every((run) => run.id.startsWith('real-'))).toBe(true)
  })

  test('prune only touches the job it was given', async () => {
    await useTempDbWithJob()
    await dbScheduledJobStore.upsert({ ...baseJob(), id: 'job-2' })
    await dbScheduledJobRunStore.upsert(
      baseRun({ id: 'other', jobId: 'job-2' }),
    )
    for (let i = 0; i < MAX_RUNS_PER_JOB + 2; i += 1) {
      await dbScheduledJobRunStore.upsert(
        baseRun({ id: `run-${i}`, startedAt: 1000 + i }),
      )
    }

    await dbScheduledJobRunStore.prune(JOB_ID)

    const ids = (await dbScheduledJobRunStore.list()).map((r) => r.id)
    expect(ids).toContain('other')
    expect(ids).toHaveLength(MAX_RUNS_PER_JOB + 1)
  })

  test('finds the previous completed run and stores attempts', async () => {
    await useTempDbWithJob()
    await dbScheduledJobRunStore.upsert(baseRun({ id: 'a', startedAt: 100 }))
    await dbScheduledJobRunStore.upsert(
      baseRun({ id: 'b', startedAt: 200, status: 'failed' }),
    )
    await dbScheduledJobRunStore.upsert(
      baseRun({ id: 'c', startedAt: 300, attempt: 3 }),
    )

    expect((await dbScheduledJobRunStore.get('c'))?.attempt).toBe(3)
    expect((await dbScheduledJobRunStore.get('a'))?.attempt).toBe(1)
    expect(
      (await dbScheduledJobRunStore.previousCompleted(JOB_ID, 300, 'c'))?.id,
    ).toBe('a')
    expect(
      await dbScheduledJobRunStore.previousCompleted(JOB_ID, 100, 'a'),
    ).toBeNull()
  })
})
