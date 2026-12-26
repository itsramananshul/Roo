import { describe, expect, it } from 'bun:test'
import type { ScheduledJobRunRow } from '../../../src/lib/db/schema'
import { isTooLate } from '../../../src/lib/schedules/late-report'

const row = (overrides: Partial<ScheduledJobRunRow>) =>
  ({
    status: 'completed',
    completedAt: 200,
    error: null,
    ...overrides,
  }) as ScheduledJobRunRow
const failed = (error: string) => row({ status: 'failed', error })

describe('isTooLate', () => {
  it('keeps a finished result', () => {
    const old = row({})
    expect(isTooLate(old, { status: 'failed', completedAt: 100 })).toBe(true)
    expect(isTooLate(old, { status: 'failed', completedAt: 300 })).toBe(true)
    expect(isTooLate(old, { status: 'running' })).toBe(true)
  })

  it('keeps a run stopped, unless the agent was done after all', () => {
    const stopped = failed('Cancelled by user')
    expect(isTooLate(stopped, { status: 'failed', completedAt: 300 })).toBe(
      true,
    )
    expect(isTooLate(stopped, { status: 'running' })).toBe(true)
    expect(isTooLate(stopped, { status: 'completed' })).toBe(false)
  })

  it('keeps the newer of two failures', () => {
    const known = failed('The model did not answer')
    expect(isTooLate(known, { status: 'failed', completedAt: 100 })).toBe(true)
    expect(isTooLate(known, { status: 'failed', completedAt: 300 })).toBe(false)
  })

  it('takes the real reason for a run only known as interrupted', () => {
    const lost = failed(
      'Interrupted: the browser closed or restarted during this run',
    )
    expect(isTooLate(lost, { status: 'failed', completedAt: 100 })).toBe(false)
  })

  it('takes everything while the run is going, and a first report', () => {
    const going = row({ status: 'running', completedAt: null })
    for (const status of ['running', 'failed', 'completed'] as const) {
      expect(isTooLate(going, { status, completedAt: 100 })).toBe(false)
      expect(isTooLate(null, { status, completedAt: 100 })).toBe(false)
    }
  })
})
