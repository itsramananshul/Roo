import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { isDailyAlarmMisaligned } from './createAlarmFromJob'
import { getNextScheduledTime } from './localDay'
import type { ScheduledJob } from './scheduleTypes'

// New York moves its clocks forward on 2026-03-08 and back on 2026-11-01.
// Bun applies a TZ change at runtime, which is the only way to pin the zone.
// biome-ignore lint/style/noProcessEnv: the test sets the process time zone
const env = process.env
const previousTz = env.TZ
beforeAll(() => {
  env.TZ = 'America/New_York'
})
afterAll(() => {
  if (previousTz === undefined) delete env.TZ
  else env.TZ = previousTz
})

const HOUR = 60 * 60 * 1000

const daily = (scheduleTime: string): ScheduledJob => ({
  id: 'job-1',
  name: 'Morning brief',
  query: 'brief',
  scheduleType: 'daily',
  scheduleTime,
  enabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

describe('daily alarm time', () => {
  it('keeps 09:00 local across the spring-forward change', () => {
    const firedAt = new Date(2026, 2, 7, 9, 0, 0, 50)
    const next = new Date(getNextScheduledTime('09:00', firedAt))

    expect(next.getDate()).toBe(8)
    expect(next.getHours()).toBe(9)
    expect(next.getMinutes()).toBe(0)
    // Only 23 real hours later: a fixed 24-hour period would land at 10:00.
    expect(next.getTime() - firedAt.getTime()).toBeLessThan(23 * HOUR)
  })

  it('keeps 09:00 local across the fall-back change', () => {
    const firedAt = new Date(2026, 9, 31, 9, 0, 0, 50)
    const next = new Date(getNextScheduledTime('09:00', firedAt))

    expect(next.getDate()).toBe(1)
    expect(next.getHours()).toBe(9)
    expect(next.getTime() - firedAt.getTime()).toBeGreaterThan(24 * HOUR)
  })

  it('schedules later today when the time has not passed yet', () => {
    const now = new Date(2026, 5, 10, 8, 30)
    const next = new Date(getNextScheduledTime('09:00', now))

    expect(next.getDate()).toBe(10)
    expect(next.getHours()).toBe(9)
  })

  it('flags a pending alarm an hour off after a clock change', () => {
    const now = new Date(2026, 2, 8, 7, 0)
    const drifted = new Date(2026, 2, 8, 10, 0).getTime()
    const aligned = new Date(2026, 2, 8, 9, 0).getTime()

    expect(isDailyAlarmMisaligned(daily('09:00'), drifted, now)).toBe(true)
    expect(isDailyAlarmMisaligned(daily('09:00'), aligned, now)).toBe(false)
  })

  it('leaves an alarm that is already due to fire', () => {
    const now = new Date(2026, 2, 8, 11, 0)
    const due = new Date(2026, 2, 8, 10, 0).getTime()

    expect(isDailyAlarmMisaligned(daily('09:00'), due, now)).toBe(false)
  })
})
