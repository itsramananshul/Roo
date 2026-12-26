import { describe, expect, it } from 'bun:test'
import { missedRunDue } from './missedRun'
import type { ScheduledJob, ScheduledJobRun } from './scheduleTypes'

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 5, day, hour, minute)

const job = (overrides: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: 'job-1',
  name: 'Morning brief',
  query: 'brief',
  scheduleType: 'daily',
  scheduleTime: '09:00',
  enabled: true,
  createdAt: at(1, 8).toISOString(),
  updatedAt: at(1, 8).toISOString(),
  ...overrides,
})

const run = (
  startedAt: Date,
  status: ScheduledJobRun['status'] = 'completed',
): ScheduledJobRun => ({
  id: crypto.randomUUID(),
  jobId: 'job-1',
  startedAt: startedAt.toISOString(),
  status,
})

describe('missedRunDue', () => {
  it('catches up a daily run missed while the browser was closed', () => {
    expect(missedRunDue(job(), [run(at(8, 9))], at(10, 10))).toBe(true)
    expect(missedRunDue(job(), [], at(10, 8, 59))).toBe(false)
  })

  it('does not run a task made after its time today', () => {
    const made = at(10, 15).toISOString()
    const fresh = job({ createdAt: made, updatedAt: made })
    expect(missedRunDue(fresh, [], at(10, 16))).toBe(false)
    expect(missedRunDue(fresh, [], at(11, 10))).toBe(true)
  })

  it('does not run a task resumed after its time today', () => {
    const resumed = job({ updatedAt: at(10, 15).toISOString() })
    expect(missedRunDue(resumed, [run(at(2, 9))], at(10, 16))).toBe(false)
  })

  it('waits a full interval after an interval task was made or resumed', () => {
    const every2h = job({
      scheduleType: 'hourly',
      scheduleTime: undefined,
      scheduleInterval: 2,
      updatedAt: at(10, 15).toISOString(),
    })
    expect(missedRunDue(every2h, [], at(10, 16))).toBe(false)
    expect(missedRunDue(every2h, [], at(10, 17))).toBe(true)
  })

  it('leaves tasks that ran in the last 24 hours or are running', () => {
    expect(missedRunDue(job(), [run(at(9, 12))], at(10, 10))).toBe(false)
    expect(missedRunDue(job(), [run(at(5, 9), 'running')], at(10, 10))).toBe(
      false,
    )
  })
})
