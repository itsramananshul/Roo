import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  mock,
  setSystemTime,
} from 'bun:test'
import {
  createAlarmFromJob,
  isDailyAlarmMisaligned,
} from './createAlarmFromJob'
import { getNextScheduledTime } from './localDay'
import type { ScheduledJob } from './scheduleTypes'

mock.module('@wxt-dev/storage', () => ({
  storage: {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}))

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

describe('interval alarm delay', () => {
  const intervalJob = (
    overrides: Partial<ScheduledJob> = {},
  ): ScheduledJob => ({
    id: 'job-interval',
    name: 'Check prices',
    query: 'check',
    scheduleType: 'hourly',
    scheduleTime: undefined,
    scheduleInterval: 24,
    enabled: true,
    createdAt: new Date(2026, 5, 8, 12, 0).toISOString(),
    updatedAt: new Date(2026, 5, 8, 12, 0).toISOString(),
    ...overrides,
  })

  const alarmsAt = async (job: ScheduledJob, now: Date) => {
    const created: Array<{ name: string; info: unknown }> = []
    const previous = Reflect.get(globalThis, 'chrome')
    Reflect.set(globalThis, 'chrome', {
      alarms: {
        create: async (name: string, info: unknown) => {
          created.push({ name, info })
        },
      },
    })
    setSystemTime(now)
    try {
      await createAlarmFromJob(job, now)
    } finally {
      setSystemTime()
      if (previous === undefined) Reflect.deleteProperty(globalThis, 'chrome')
      else Reflect.set(globalThis, 'chrome', previous)
    }
    return created
  }

  it('waits only for the rest of the interval since it was set up', async () => {
    const now = new Date(2026, 5, 10, 11, 30)
    const created = await alarmsAt(
      intervalJob({
        homeSince: new Date(2026, 5, 8, 12, 0).toISOString(),
        lastRunAt: new Date(2026, 5, 9, 12, 20).toISOString(),
      }),
      now,
    )
    expect(created[0]?.info).toEqual({
      delayInMinutes: 30,
      periodInMinutes: 24 * 60,
    })
  })

  it('keeps the grid time after a run that ended late', async () => {
    const now = new Date(2026, 5, 10, 9, 40)
    const created = await alarmsAt(
      intervalJob({
        scheduleInterval: 1,
        homeSince: new Date(2026, 5, 10, 8, 0).toISOString(),
        lastRunAt: new Date(2026, 5, 10, 9, 20).toISOString(),
      }),
      now,
    )
    expect(created[0]?.info).toEqual({
      delayInMinutes: 20,
      periodInMinutes: 60,
    })
  })

  it('starts the wait again from an edit after the last run', async () => {
    const now = new Date(2026, 5, 10, 12, 0)
    const created = await alarmsAt(
      intervalJob({
        scheduleInterval: 1,
        homeSince: new Date(2026, 5, 10, 11, 30).toISOString(),
        lastRunAt: new Date(2026, 5, 10, 10, 0).toISOString(),
      }),
      now,
    )
    expect(created[0]?.info).toEqual({
      delayInMinutes: 30,
      periodInMinutes: 60,
    })
  })

  it('schedules the next grid time when the last one is overdue', async () => {
    const now = new Date(2026, 5, 10, 12, 0)
    const created = await alarmsAt(
      intervalJob({
        scheduleInterval: 1,
        homeSince: new Date(2026, 5, 10, 8, 0).toISOString(),
        lastRunAt: new Date(2026, 5, 10, 9, 30).toISOString(),
      }),
      now,
    )
    expect(created[0]?.info).toEqual({
      delayInMinutes: 60,
      periodInMinutes: 60,
    })
  })
})
