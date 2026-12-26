import { describe, expect, it } from 'bun:test'
import type { ScheduledJob } from './scheduleTypes'
import { createSlotClaims, scheduledSlot, slotStart } from './slots'

const job = (overrides: Partial<ScheduledJob>): ScheduledJob => ({
  id: 'job-1',
  name: 'Morning brief',
  query: 'brief',
  scheduleType: 'daily',
  scheduleTime: '09:00',
  enabled: true,
  createdAt: new Date(2026, 0, 1, 0, 0).toISOString(),
  updatedAt: new Date(2026, 0, 1, 0, 0).toISOString(),
  ...overrides,
})

describe('scheduled slots', () => {
  it('puts a daily firing in the latest 09:00 at or before it', () => {
    const daily = job({})
    const nineToday = scheduledSlot(daily, new Date(2026, 5, 10, 9, 0, 0, 40))

    expect(scheduledSlot(daily, new Date(2026, 5, 10, 11, 15))).toBe(nineToday)
    expect(scheduledSlot(daily, new Date(2026, 5, 10, 8, 59))).not.toBe(
      nineToday,
    )
    expect(scheduledSlot(daily, new Date(2026, 5, 11, 9, 0))).not.toBe(
      nineToday,
    )
  })

  it('counts whole intervals since creation for interval jobs', () => {
    const every30 = job({
      scheduleType: 'minutes',
      scheduleTime: undefined,
      scheduleInterval: 30,
    })

    const second = scheduledSlot(every30, new Date(2026, 0, 1, 0, 31))
    expect(scheduledSlot(every30, new Date(2026, 0, 1, 0, 59))).toBe(second)
    expect(scheduledSlot(every30, new Date(2026, 0, 1, 1, 0))).not.toBe(second)
    expect(slotStart(second ?? '')).toBe(new Date(2026, 0, 1, 0, 30).getTime())
  })
})

describe('slots of a task that was edited or resumed', () => {
  it('counts whole intervals from then, like its new alarm', () => {
    const resumedAt = new Date(2026, 0, 3, 10, 0).getTime()
    const daylong = job({
      scheduleType: 'hourly',
      scheduleTime: undefined,
      scheduleInterval: 24,
      homeSince: new Date(resumedAt).toISOString(),
    })
    const start = (at: Date) => slotStart(scheduledSlot(daylong, at) ?? '')

    expect(start(new Date(2026, 0, 3, 12, 0))).toBe(resumedAt)
    expect(start(new Date(2026, 0, 4, 9, 59))).toBe(resumedAt)
    expect(start(new Date(2026, 0, 4, 10, 0))).toBe(resumedAt + 86_400_000)
    // A retry of a run from before it.
    expect(start(new Date(2026, 0, 3, 9, 0))).toBe(resumedAt - 86_400_000)
  })
})

describe('slot claims', () => {
  it('lets only the first of the alarm and the catch-up run a missed slot', () => {
    const claims = createSlotClaims()
    const daily = job({})
    const startup = new Date(2026, 5, 10, 10, 0)

    expect(claims.claim(daily, startup)).toBe(true)
    expect(claims.claim(daily, new Date(startup.getTime() + 2_000))).toBe(false)
  })

  it('runs the next occurrence after the interval was made longer', () => {
    const claims = createSlotClaims()
    const hourly = job({
      scheduleType: 'hourly',
      scheduleTime: undefined,
      scheduleInterval: 1,
    })

    expect(claims.claim(hourly, new Date(2026, 0, 1, 1, 0))).toBe(true)
    // Made "every 2 hours" at 01:30, so the next run is at 03:30.
    const slower = { ...hourly, scheduleInterval: 2 }
    expect(claims.claim(slower, new Date(2026, 0, 1, 3, 30))).toBe(true)
  })

  it('allows the next occurrence and other jobs', () => {
    const claims = createSlotClaims()
    const daily = job({})

    expect(claims.claim(daily, new Date(2026, 5, 10, 9, 0))).toBe(true)
    expect(
      claims.claim(job({ id: 'job-2' }), new Date(2026, 5, 10, 9, 0)),
    ).toBe(true)
    expect(claims.claim(daily, new Date(2026, 5, 11, 9, 0))).toBe(true)
  })
})
