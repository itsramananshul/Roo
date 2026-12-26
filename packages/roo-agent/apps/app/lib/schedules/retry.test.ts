import { describe, expect, it } from 'bun:test'
import {
  clearRetryAlarms,
  nextRetryAttempt,
  parseRetryAlarm,
  parseWatchAlarm,
  planUnreachableRetry,
  retryAlarmName,
  retryDelayMinutes,
  watchAlarmName,
} from './retry'

describe('scheduled run retries', () => {
  it('backs off 1, 5, 15 minutes and then longer', () => {
    expect([1, 2, 3, 4, 5, 9].map(retryDelayMinutes)).toEqual([
      1, 5, 15, 30, 60, 60,
    ])
  })

  it('retries up to maxRetries extra attempts', () => {
    const next = (failedAttempt: number, maxRetries?: number) =>
      nextRetryAttempt({ failedAttempt, maxRetries, cancelled: false })
    expect(next(1, 2)).toBe(2)
    expect(next(2, 2)).toBe(3)
    expect(next(3, 2)).toBeNull()
    expect(next(1, 0)).toBeNull()
    // The server default when an older row carries no value.
    expect(next(2)).toBe(3)
  })

  it('never retries a cancelled run', () => {
    expect(
      nextRetryAttempt({ failedAttempt: 1, maxRetries: 5, cancelled: true }),
    ).toBeNull()
  })

  it('round-trips retry alarm names and ignores schedule alarms', () => {
    const name = retryAlarmName('job:with-colon', 3)
    expect(parseRetryAlarm(name)).toEqual({
      jobId: 'job:with-colon',
      attempt: 3,
    })
    expect(name.startsWith('scheduled-job-')).toBe(false)
    expect(parseRetryAlarm('scheduled-job-abc')).toBeNull()
  })

  it('carries the retry policy in the alarm name', () => {
    const name = retryAlarmName('job:x', 2, {
      maxRetries: 4,
      notifyOnFailure: false,
    })
    expect(parseRetryAlarm(name)).toEqual({
      jobId: 'job:x',
      attempt: 2,
      maxRetries: 4,
      notifyOnFailure: false,
    })
    expect(name.startsWith('scheduled-job-')).toBe(false)
  })

  it('carries the occurrence being retried', () => {
    const policy = {
      maxRetries: 4,
      notifyOnFailure: true,
      dueAt: 1234,
      slot: 'daily-1400-2026-06-10',
    }
    expect(parseRetryAlarm(retryAlarmName('job:x', 2, policy))).toEqual({
      jobId: 'job:x',
      attempt: 2,
      ...policy,
    })
  })

  it('carries the run being retried', () => {
    const policy = { maxRetries: 4, notifyOnFailure: true, retryOf: 'run-1' }
    for (const due of [{}, { dueAt: 1234 }]) {
      const name = retryAlarmName('job:x', 2, { ...policy, ...due })
      expect(parseRetryAlarm(name)).toEqual({
        jobId: 'job:x',
        attempt: 2,
        ...policy,
        ...due,
      })
    }
  })

  it('reads an alarm set before the browser was updated', () => {
    const old = { jobId: 'job:x', attempt: 2, maxRetries: 4 }
    expect(parseRetryAlarm('scheduled-retry:2.4.1.1234:job:x')).toEqual({
      ...old,
      notifyOnFailure: true,
      dueAt: 1234,
    })
    expect(parseRetryAlarm('scheduled-retry:2.4.0:job:x')).toEqual({
      ...old,
      notifyOnFailure: false,
    })
  })

  it('names the occurrence another profile has in its own alarm', () => {
    const name = watchAlarmName('job:x', 'daily-1234')
    expect(parseWatchAlarm(name)).toEqual({
      jobId: 'job:x',
      slot: 'daily-1234',
    })
    expect(name.startsWith('scheduled-job-')).toBe(false)
    expect(parseRetryAlarm(name)).toBeNull()
    expect(parseWatchAlarm('scheduled-job-abc')).toBeNull()
  })

  it('keeps the chain going when a retry finds the server down', () => {
    // Attempt 2 of a job allowing 3 retries: schedule attempt 3.
    expect(
      planUnreachableRetry({
        jobId: 'j',
        attempt: 2,
        maxRetries: 3,
        notifyOnFailure: true,
      }),
    ).toEqual({ kind: 'retry', attempt: 3, delayInMinutes: 5 })
    // The last allowed attempt: stop and notify, as a failed run would.
    expect(
      planUnreachableRetry({
        jobId: 'j',
        attempt: 4,
        maxRetries: 3,
        notifyOnFailure: true,
      }),
    ).toEqual({ kind: 'final', notify: true })
    expect(
      planUnreachableRetry({
        jobId: 'j',
        attempt: 2,
        maxRetries: 1,
        notifyOnFailure: false,
      }),
    ).toEqual({ kind: 'final', notify: false })
  })

  it('clears every pending retry of one job, in either name format', async () => {
    const names = [
      retryAlarmName('job-a', 2),
      retryAlarmName('job-a', 3, { maxRetries: 3, notifyOnFailure: true }),
      retryAlarmName('job-b', 2),
      'scheduled-job-job-a',
    ]
    const cleared: string[] = []
    const original = Reflect.get(globalThis, 'chrome')
    Reflect.set(globalThis, 'chrome', {
      alarms: {
        getAll: async () => names.map((name) => ({ name })),
        clear: async (name: string) => {
          cleared.push(name)
          return true
        },
      },
    })
    try {
      await clearRetryAlarms('job-a')
    } finally {
      if (original === undefined) Reflect.deleteProperty(globalThis, 'chrome')
      else Reflect.set(globalThis, 'chrome', original)
    }
    expect(cleared.sort()).toEqual([names[0], names[1]].sort())
  })
})
