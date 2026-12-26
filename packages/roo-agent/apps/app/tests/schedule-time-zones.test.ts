import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Outcome, Step } from './time-zone-world'

const NEW_YORK = 'America/New_York'
const LOS_ANGELES = 'America/Los_Angeles'
const CHICAGO = 'America/Chicago'
const HONOLULU = 'Pacific/Honolulu'
const LONDON = 'Europe/London'
const TOKYO = 'Asia/Tokyo'

let dir: string
let world: ReturnType<typeof Bun.spawn>
let answer: (message: unknown) => void = () => {}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'roo-time-zones-'))
  const ready = new Promise((resolve) => {
    answer = resolve
  })
  world = Bun.spawn(
    [
      process.execPath,
      resolve(import.meta.dir, 'time-zone-world.ts'),
      join(dir, 'roo.sqlite'),
    ],
    {
      cwd: resolve(import.meta.dir, '..'),
      ipc: (message) => answer(message),
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
    },
  )
  await ready
})

afterAll(async () => {
  world.kill('SIGKILL')
  await world.exited
  rmSync(dir, { recursive: true, force: true })
})

async function live(...steps: Step[]): Promise<Outcome> {
  const result = await new Promise<Outcome & { failure?: string }>((done) => {
    answer = done as (message: unknown) => void
    world.send(steps)
  })
  if (result.failure) throw new Error(result.failure)
  return result
}

const zone = (to: string): Step => ({ do: 'zone', to })
const clock = (to: string): Step => ({ do: 'clock', to })
const wait = (hours: number): Step => ({ do: 'wait', hours })
const sleep = (hours: number): Step => ({ do: 'sleep', hours })
const look: Step = { do: 'look' }
const start: Step = { do: 'start' }
const reopen: Step = { do: 'reopen' }
const edit = (job: Extract<Step, { do: 'edit' }>['job']): Step => ({
  do: 'edit',
  job,
})
const save = (job: Extract<Step, { do: 'save' }>['job'] = {}): Step => ({
  do: 'save',
  job,
})
/** Lands in another time zone, where Roo looks at the clock. */
const fly = (to: string): Step[] => [zone(to), look]

/** A task for 14:00, made in New York at 10:00 on June 10. */
const task = [zone(NEW_YORK), clock('2026-06-10T10:00'), save()]

describe('a daily task on a journey', () => {
  it('does not run again in the other zones of a day it ran on', async () => {
    for (const last of [CHICAGO, HONOLULU]) {
      const { runs, errors } = await live(
        ...task,
        wait(4.5), // 14:30 in New York
        ...fly(LOS_ANGELES), // 11:30
        wait(3), // 14:30
        ...fly(last), // 16:30 or 11:30
        wait(4),
      )
      expect(runs).toEqual(['6-10 14:00'])
      expect(errors).toEqual([])
    }
  })

  it('runs once on the day after a flight', async () => {
    const { runs } = await live(
      ...task,
      wait(5),
      ...fly(LOS_ANGELES), // 12:00
      wait(48),
    )
    expect(runs).toEqual(['6-10 14:00', '6-11 14:00'])
  })

  it('does so too when its alarm goes off before Roo looked', async () => {
    const { runs, errors } = await live(
      ...task,
      wait(5),
      zone(LOS_ANGELES),
      wait(48),
    )
    expect(runs).toEqual(['6-10 14:00', '6-11 14:00'])
    expect(errors).toEqual([])
  })

  it('runs at the local time after a flight west before it', async () => {
    const { runs } = await live(...task, ...fly(LOS_ANGELES), wait(10))
    expect(runs).toEqual(['6-10 14:00'])
  })

  it('runs on landing when its time that day was jumped over', async () => {
    const { runs, errors } = await live(
      ...task,
      wait(3), // 13:00
      ...fly(LONDON), // 18:00
      wait(24),
    )
    expect(runs).toEqual(['6-10 18:00', '6-11 14:00'])
    expect(errors).toEqual([])
  })

  it('says so, once, when a whole day was jumped over', async () => {
    const { runs, errors, notifications } = await live(
      ...task,
      wait(3), // 13:00
      ...fly(TOKYO), // 02:00 on June 11
      look,
      wait(24),
    )
    expect(runs).toEqual(['6-11 14:00'])
    expect(errors).toEqual([
      'Did not run on June 10: the time zone of this computer changed, and 14:00 was skipped that day.',
    ])
    expect(notifications).toEqual([`Failed: ${errors[0]}`])
    const quiet = await live(
      ...task.slice(0, 2),
      save({ notifyOnFailure: false }),
      ...fly('Pacific/Kiritimati'),
    )
    expect(quiet.notifications).toEqual([])
    expect(quiet.errors).toHaveLength(1)
  })

  it('says so between two islands with the same time on another day', async () => {
    const { runs, errors } = await live(
      zone('Pacific/Pago_Pago'),
      clock('2026-06-10T10:00'),
      save(),
      ...fly('Pacific/Tongatapu'),
      wait(5),
    )
    expect(runs).toEqual(['6-11 14:00'])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('June 10')
  })

  it('is right when the computer slept or Roo was closed meanwhile', async () => {
    const west = await live(
      ...task,
      wait(5),
      sleep(21), // 12:00 on June 11 in New York
      zone(HONOLULU), // 06:00
      start,
      wait(10),
    )
    expect(west.runs).toEqual(['6-10 14:00', '6-11 14:00'])
    const east = await live(...task, sleep(13), zone(TOKYO), start, wait(4))
    // 23:00 in New York is 12:00 on June 11 in Tokyo: made up for on landing.
    expect(east.runs).toEqual(['6-11 12:00', '6-11 14:00'])
    expect(east.errors).toEqual([])
    const late = await live(...task, sleep(1), zone(LONDON), start, wait(4))
    // 16:00 in London.
    expect(late.runs).toEqual(['6-10 16:00'])
  })

  it('does not blame the time zone for days Roo was closed', async () => {
    const { runs, errors } = await live(
      ...task,
      sleep(24 * 5),
      zone(LONDON), // 15:00
      start,
    )
    expect(runs).toEqual(['6-15 15:00'])
    expect(errors).toEqual([])
  })

  it('tries again when the server was not reachable on landing', async () => {
    const { runs } = await live(
      ...task,
      wait(5),
      { do: 'offline' },
      ...fly(LOS_ANGELES),
      { do: 'online' },
      look,
      wait(25),
    )
    expect(runs).toEqual(['6-10 14:00'])
  })

  it('waits for the server when the old alarm goes off without it', async () => {
    const { runs } = await live(
      ...task,
      wait(5),
      zone(LOS_ANGELES),
      { do: 'offline' },
      wait(23.5), // 11:30 on June 11
      { do: 'online' },
      wait(1),
      look,
      wait(4),
    )
    expect(runs).toEqual(['6-10 14:00', '6-11 14:00'])
  })

  it('knows alarms that an older version left', async () => {
    const { runs } = await live(
      ...task,
      wait(5),
      { do: 'forget' },
      start,
      ...fly(LOS_ANGELES),
      wait(48),
    )
    expect(runs).toEqual(['6-10 14:00', '6-11 14:00'])
  })

  it('runs again the same day only when its time was changed', async () => {
    const { runs } = await live(
      ...task,
      wait(5),
      save({ scheduleTime: '16:00' }),
      wait(2),
    )
    expect(runs).toEqual(['6-10 14:00', '6-10 16:00'])
  })

  const ZONES = [
    NEW_YORK,
    LOS_ANGELES,
    CHICAGO,
    HONOLULU,
    LONDON,
    TOKYO,
    'Asia/Kolkata',
    'Pacific/Auckland',
    'Pacific/Pago_Pago',
    'Pacific/Apia',
    'Pacific/Kiritimati',
  ]

  it('has one run or one word for each day, whatever the order', async () => {
    // Fixed, so that a failure can be repeated.
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    for (let journey = 0; journey < 60; journey++) {
      const steps: Step[] = []
      for (let leg = 0; leg < 8; leg++) {
        steps.push(zone(ZONES[random(ZONES.length)]))
        if (random(3) > 0) steps.push(look)
        steps.push(wait(random(40) / 2))
      }
      const { runs, errors } = await live(...task, ...steps, look, wait(24))
      const ran = runs.map((run) => run.split(' ')[0])
      const told = errors.map((error) => {
        const day = /June (\d+)/.exec(error)?.[1] ?? '?'
        return `6-${day.padStart(2, '0')}`
      })
      const where = JSON.stringify({ steps, runs, errors })
      expect(new Set(ran).size, where).toBe(ran.length)
      const days = [...ran, ...told].sort()
      expect(new Set(days).size, where).toBe(days.length)
      const first = 10
      const last = Number(days.at(-1)?.split('-')[1])
      const all = Array.from(
        { length: last - first + 1 },
        (_, i) => `6-${first + i}`,
      )
      expect(days, where).toEqual(all)
    }
  }, 60_000)
})

describe('a daily task that was missed', () => {
  /** Ways to find out: Roo looks, an old alarm goes off, or Roo is opened. */
  const WAYS = [look, wait(0), start]
  /** From 13:00 in New York on June 10. */
  const missed = (hours: number, to: string, way: Step, ...then: Step[]) =>
    live(...task, wait(3), sleep(hours), zone(to), way, ...then, wait(24))

  it.each([
    ['12:00 the next day', 23, NEW_YORK, ['6-11 12:00', '6-11 14:00']],
    ['a flight west, 09:00', 23, LOS_ANGELES, ['6-11 09:00', '6-11 14:00']],
    ['a flight west, same day', 8, LOS_ANGELES, ['6-10 18:00', '6-11 14:00']],
    ['a flight west, 16:00', 30, LOS_ANGELES, ['6-11 16:00', '6-12 14:00']],
    ['a flight east, 12:00', 18, LONDON, ['6-11 12:00', '6-11 14:00']],
    ['three days', 71, LOS_ANGELES, ['6-13 09:00', '6-13 14:00']],
  ])('is caught up once: %s', async (_name, hours, to, expected) => {
    for (const way of WAYS) {
      const { runs, errors, notifications } = await missed(hours, to, way)
      expect({ runs, errors, notifications }).toEqual({
        runs: expected,
        errors: [],
        notifications: [],
      })
    }
  })

  it('has one run when its next time is only minutes away', async () => {
    for (const way of WAYS) {
      for (const [hours, to] of [
        [24.75, NEW_YORK],
        [27.75, LOS_ANGELES],
      ] as const) {
        const { runs, errors } = await missed(hours, to, way)
        expect(runs).toEqual(['6-11 14:00'])
        expect(errors).toEqual([])
      }
      // Closed again before that time came.
      const { runs } = await missed(24.75, NEW_YORK, way, sleep(2), start)
      expect(runs).toEqual(['6-11 15:45', '6-12 14:00'])
    }
  })

  /** The computer wakes up: the overdue alarm goes off. */
  const awake = wait(0)
  /** From 13:45 on June 11, with the run of June 10 missed and left out. */
  const leftOut = (way: Step) => [...task, wait(3), sleep(24.75), way]

  it.each([
    ['asleep', awake],
    ['closed', reopen],
  ])(
    'still runs when Roo is only ever on from 13:45 to 13:51 (%s)',
    async (_name, way) => {
      const { runs, errors } = await live(
        ...leftOut(way),
        ...Array.from({ length: 6 }, () => [
          wait(0.1),
          sleep(23.9),
          way,
        ]).flat(),
        // On at 14:00 again: that one is on time, and so is the next day's.
        wait(24.5),
      )
      expect(runs).toEqual([
        ...[12, 13, 14, 15, 16, 17].map((day) => `6-${day} 13:45`),
        '6-17 14:00',
        '6-18 14:00',
      ])
      expect(errors).toEqual([])
    },
  )

  it('is left out again once a run came on time', async () => {
    const { runs } = await live(
      ...leftOut(awake),
      wait(1), // 14:45
      sleep(47), // 13:45 on June 13
      awake,
      wait(1),
    )
    expect(runs).toEqual(['6-11 14:00', '6-13 14:00'])
  })

  it('is left out in the evening when it is due after midnight', async () => {
    for (const way of [awake, start, reopen]) {
      const { runs } = await live(
        zone(NEW_YORK),
        clock('2026-06-09T20:00'),
        save({ scheduleTime: '00:10' }),
        sleep(27.8), // 23:48 on June 10
        way,
        wait(1),
      )
      expect(runs).toEqual(['6-11 00:10'])
    }
  })

  it.each([
    ['earlier', { scheduleTime: '09:00' }, ['6-11 13:45', '6-12 09:00']],
    ['later', { scheduleTime: '18:00' }, ['6-11 13:45', '6-11 18:00']],
    ['a little later', { scheduleTime: '14:05' }, ['6-11 14:05']],
    ['the same time', { name: 'New name' }, ['6-11 14:00']],
    [
      'every 12 hours',
      { scheduleType: 'hourly', scheduleInterval: 12 },
      ['6-11 13:45', '6-12 01:45'],
    ],
  ] as const)(
    'is caught up when an edit moves the next run away: %s',
    async (_name, changes, expected) => {
      for (const first of [awake, reopen]) {
        for (const then of [look, reopen]) {
          const { runs, errors } = await live(
            ...leftOut(first),
            edit(changes),
            then,
            wait(20),
          )
          expect(runs).toEqual([...expected])
          expect(errors).toEqual([])
        }
      }
    },
  )

  it('is caught up later when Roo was closed right after the edit', async () => {
    const { runs } = await live(
      ...leftOut(awake),
      edit({ scheduleTime: '09:00' }),
      sleep(5), // 18:45
      reopen,
      wait(20),
    )
    expect(runs).toEqual(['6-11 18:45', '6-12 09:00'])
    // Its new time was missed too: one run for both.
    const both = await live(
      ...leftOut(awake),
      edit({ scheduleTime: '09:00' }),
      sleep(24), // 13:45 on June 12
      reopen,
      wait(20),
    )
    expect(both.runs).toEqual(['6-12 13:45', '6-13 09:00'])
  })

  it('is caught up when a flight moves the next run away', async () => {
    const { runs, errors } = await live(
      ...leftOut(awake),
      ...fly(LOS_ANGELES), // 10:45
      wait(24),
    )
    expect(runs).toEqual(['6-11 10:45', '6-11 14:00'])
    expect(errors).toEqual([])
    const east = await live(...leftOut(awake), ...fly(LONDON), wait(24))
    expect(east.runs).toEqual(['6-11 18:45', '6-12 14:00'])
  })

  it('is not caught up when the user paused the task', async () => {
    for (const way of [look, reopen]) {
      const { runs } = await live(
        ...leftOut(awake),
        edit({ enabled: false }),
        way,
        wait(0.5),
        edit({ enabled: true }),
        way,
        wait(24),
      )
      expect(runs).toEqual(['6-12 14:00'])
    }
  })

  it('goes on every day after flights and nights, without a flood', async () => {
    let seed = 13
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    const zones = [NEW_YORK, LOS_ANGELES, HONOLULU, LONDON, TOKYO]
    for (let journey = 0; journey < 60; journey++) {
      const steps: Step[] = []
      let days = 0
      for (let leg = 0; leg < 8; leg++) {
        const [slept, awake] = [random(80) / 2, random(40) / 2]
        days += (slept + awake) / 24
        steps.push(sleep(slept), zone(zones[random(zones.length)]))
        steps.push(WAYS[random(3)], wait(awake))
      }
      const { runs, errors } = await live(...task, ...steps, wait(72))
      const where = JSON.stringify({ steps, runs, errors })
      const [before, last] = runs.slice(-2).map((run) => run.split(/[- ]/))
      expect([before[2], last[2]], where).toEqual(['14:00', '14:00'])
      expect(Number(last[1]) - Number(before[1]), where).toBe(1)
      // One for each day at most, and a flight can add one.
      expect(runs.length + errors.length, where).toBeLessThan(days + 3 + 2)
    }
  }, 60_000)
})

describe('a daily task when the clock changes', () => {
  it('runs once a day through summer and winter time', async () => {
    for (const [day, time, expected] of [
      // 02:30 does not exist on March 8 in New York.
      ['2026-03-06', '02:30', ['3-07 02:30', '3-08 03:30', '3-09 02:30']],
      // 01:30 comes twice on November 1.
      ['2026-10-30', '01:30', ['10-31 01:30', '11-01 01:30', '11-02 01:30']],
    ] as const) {
      const { runs, errors } = await live(
        zone(NEW_YORK),
        clock(`${day}T10:00`),
        save({ scheduleTime: time }),
        wait(72),
      )
      expect(runs).toEqual([...expected])
      expect(errors).toEqual([])
    }
  })

  it('does not run again when it is set back an hour', async () => {
    const { runs } = await live(
      ...task,
      wait(4.5),
      clock('2026-06-10T13:30'),
      look,
      wait(24),
    )
    expect(runs).toEqual(['6-10 14:00'])
  })

  it('keeps running when it was days ahead and is put right', async () => {
    const { runs, errors } = await live(
      zone(NEW_YORK),
      clock('2026-06-15T10:00'),
      save(),
      wait(5),
      clock('2026-06-10T15:00'),
      look,
      wait(6 * 24),
    )
    expect(errors).toEqual([])
    expect(runs).toEqual([
      '6-15 14:00',
      ...[11, 12, 13, 14, 15, 16].map((day) => `6-${day} 14:00`),
    ])
  })
})

describe('a task that runs every few hours', () => {
  const everyThree = [
    ...task.slice(0, 2),
    save({ scheduleType: 'hourly', scheduleInterval: 3 }),
  ]

  it('keeps its rhythm on a journey', async () => {
    const { runs } = await live(
      ...everyThree,
      wait(3.5),
      ...fly(TOKYO), // 13:30 is 02:30 on June 11
      wait(6),
    )
    expect(runs).toEqual(['6-10 13:00', '6-11 05:00', '6-11 08:00'])
  })

  it('goes on when the clock was days ahead and is put right', async () => {
    const { runs } = await live(
      zone(NEW_YORK),
      clock('2026-06-15T10:00'),
      save({ scheduleType: 'hourly', scheduleInterval: 3 }),
      wait(3.5),
      clock('2026-06-10T09:00'),
      look,
      wait(6.5),
    )
    expect(runs).toHaveLength(3)
  })
})
