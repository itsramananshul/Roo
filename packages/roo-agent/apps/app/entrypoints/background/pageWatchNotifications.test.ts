import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import type {
  PageWatchChange,
  PageWatchChangesQuery,
} from '@/modules/schedules/watches.api'

const SECOND = 1_000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE

/** Time that only moves forward, as timers see it; the clock is on top. */
let elapsed = 0
let clockOffset = 0
const clock = () => elapsed + clockOffset

type Alarm = { name: string; scheduledTime: number; periodInMinutes: number }

/**
 * Alarms as Chromium runs them (extensions/browser/api/alarms/
 * alarm_manager.cc): saved with the clock time they are due, and none of an
 * extension's alarms go off until 30 seconds after the clock time of its last
 * one. Only that last time is forgotten when the browser restarts.
 */
const alarms = new Map<string, Alarm>()
let lastAlarmTime: number | undefined

function runDueAlarms(): void {
  const now = clock()
  if (lastAlarmTime !== undefined && lastAlarmTime + 30 * SECOND > now) return
  for (const alarm of alarms.values()) {
    if (alarm.scheduledTime > now) continue
    lastAlarmTime = now
    const period = alarm.periodInMinutes * MINUTE
    const missed = Math.floor((now - alarm.scheduledTime) / period)
    const name = alarm.name
    alarm.scheduledTime += period * (missed + 1)
    if (!worker) startWorker()
    for (const listener of worker?.alarmListeners ?? []) listener({ name })
  }
}

interface Worker {
  alarmListeners: Array<(alarm: { name: string }) => void>
  timers: Array<{ run: () => void; period: number; at: number }>
}
let worker: Worker | null = null

/** The server: every change ever saved, in the order it was added. */
let saved: PageWatchChange[] = []
let polls = 0
let serverUp = true
const shown: string[] = []
const stored = new Map<string, unknown>()
const claimAnswers = new Map<string, 'granted' | 'done' | 'wait'>()
let claimCalls: string[][] = []
let acknowledged: string[][] = []

mock.module('@/modules/schedules/watches.api', () => ({
  listPageWatchChanges: async (query: PageWatchChangesQuery) => {
    if (!serverUp) throw new TypeError('Failed to fetch')
    polls++
    const changes = saved
      .filter((each) =>
        'after' in query
          ? each.row > (query.after[each.watchId] ?? 0)
          : each.checkedAt > query.since,
      )
      .slice(0, 50)
    const newestRows = Object.fromEntries(
      saved.map(({ watchId, row }) => [watchId, row]),
    )
    return { changes, newestRows }
  },
  claimWatchNotifications: async (
    _workerId: string,
    changes: Array<{ watchId: string; checkId: string }>,
  ) => {
    claimCalls.push(changes.map((change) => change.checkId))
    return Object.fromEntries(
      changes.map((change) => [
        change.checkId,
        claimAnswers.get(change.checkId) ?? 'granted',
      ]),
    )
  },
  acknowledgeWatchNotifications: async (
    _workerId: string,
    changes: Array<{ watchId: string; checkId: string }>,
  ) => {
    acknowledged.push(changes.map((change) => change.checkId))
  },
}))
mock.module('./scheduleNotifications', () => ({
  registerScheduleNotificationClicks: () => {},
  notifyWatchChanged: async ({ name }: { name: string }) => {
    shown.push(name)
  },
  notifyWatchesChanged: async ({ names }: { names: string[] }) => {
    shown.push(...names)
  },
}))
mock.module('@wxt-dev/storage', () => ({
  storage: {
    defineItem: <T>(key: string, { fallback }: { fallback: T }) => ({
      getValue: async () => stored.get(key) ?? fallback,
      setValue: async (value: T) => void stored.set(key, value),
    }),
  },
}))

const real = {
  chrome: Reflect.get(globalThis, 'chrome'),
  dateNow: Date.now,
  performanceNow: performance.now,
  setInterval: globalThis.setInterval,
}
Reflect.set(globalThis, 'chrome', {
  alarms: {
    get: async (name: string) => {
      const alarm = alarms.get(name)
      return alarm && { ...alarm }
    },
    create: async (name: string, info: { periodInMinutes: number }) => {
      const { periodInMinutes } = info
      const scheduledTime = clock() + periodInMinutes * MINUTE
      alarms.set(name, { name, scheduledTime, periodInMinutes })
    },
    onAlarm: {
      addListener: (listener: Worker['alarmListeners'][number]) =>
        worker?.alarmListeners.push(listener),
    },
  },
})
Date.now = clock
performance.now = () => elapsed
Reflect.set(globalThis, 'setInterval', (run: () => void, period: number) =>
  worker?.timers.push({ run, period, at: elapsed + period }),
)
afterAll(() => {
  Reflect.set(globalThis, 'chrome', real.chrome)
  Date.now = real.dateNow
  performance.now = real.performanceNow
  globalThis.setInterval = real.setInterval
})

const { pageWatchNotifications } = await import('./pageWatchNotifications')

function startWorker(): void {
  worker = { alarmListeners: [], timers: [] }
  pageWatchNotifications()
}

function stopWorker(): void {
  worker = null
}

function restartBrowser(): void {
  stopWorker()
  lastAlarmTime = undefined
  startWorker()
}

async function pass(duration: number): Promise<void> {
  for (const end = elapsed + duration; elapsed < end; ) {
    elapsed += SECOND
    runDueAlarms()
    for (const timer of worker?.timers ?? []) {
      if (timer.at > elapsed) continue
      timer.at += timer.period
      timer.run()
    }
    // Lets the poll that just started finish.
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function pageChanges(name: string, watchId = name): void {
  saved.push({
    row: saved.length + 1,
    checkId: `check-${name}`,
    watchId,
    name,
    url: 'https://example.com/',
    notify: true,
    checkedAt: clock(),
    diff: null,
  })
}

describe('page watch polling', () => {
  beforeEach(async () => {
    stopWorker()
    elapsed = 0
    clockOffset = 1_000 * DAY
    lastAlarmTime = undefined
    alarms.clear()
    stored.clear()
    saved = []
    serverUp = true
    shown.length = 0
    claimAnswers.clear()
    claimCalls = []
    acknowledged = []
    startWorker()
    await pass(5 * MINUTE)
    polls = 0
  })

  it('asks once a minute and announces a change', async () => {
    pageChanges('Price')
    await pass(10 * MINUTE)
    expect(shown).toEqual(['Price'])
    expect(polls).toBe(10)
    expect(acknowledged).toEqual([['check-Price']])
  })

  it('does not announce a change another profile already announced', async () => {
    claimAnswers.set('check-Price', 'done')
    pageChanges('Price')
    await pass(10 * MINUTE)
    expect(claimCalls.length).toBeGreaterThan(0)
    expect(shown).toEqual([])
    expect(acknowledged).toEqual([])
  })

  it('waits while another profile holds the claim, then announces once granted', async () => {
    claimAnswers.set('check-Price', 'wait')
    pageChanges('Price')
    await pass(2 * MINUTE)
    expect(claimCalls.length).toBeGreaterThan(0)
    expect(shown).toEqual([])

    claimAnswers.set('check-Price', 'granted')
    await pass(2 * MINUTE)
    expect(shown).toEqual(['Price'])
    expect(acknowledged).toEqual([['check-Price']])

    await pass(20 * MINUTE)
    expect(shown).toEqual(['Price'])
  })

  it('stores the granted change while another one is still waiting', async () => {
    claimAnswers.set('check-Price', 'granted')
    claimAnswers.set('check-News', 'wait')
    pageChanges('Price')
    pageChanges('News')
    await pass(2 * MINUTE)
    expect(shown).toEqual(['Price'])
    expect(acknowledged).toEqual([['check-Price']])

    claimAnswers.set('check-News', 'granted')
    await pass(2 * MINUTE)
    expect(shown).toEqual(['Price', 'News'])
    expect(acknowledged).toEqual([['check-Price'], ['check-News']])
  })

  for (const [label, back] of [
    ['an hour', 60 * MINUTE],
    ['three days', 3 * DAY],
  ] as const) {
    it(`goes on while the browser is open after the clock is set back ${label}`, async () => {
      clockOffset -= back
      await pass(20 * SECOND)
      pageChanges('Price')
      await pass(3 * MINUTE)
      expect(shown).toEqual(['Price'])

      await pass(20 * MINUTE)
      pageChanges('News')
      await pass(2 * MINUTE)
      expect(shown).toEqual(['Price', 'News'])
    })
  }

  it('goes on after a restart when the clock was set back', async () => {
    clockOffset -= 3 * DAY
    restartBrowser()
    pageChanges('Price')
    await pass(2 * MINUTE)
    expect(shown).toEqual(['Price'])

    // The alarm works again: it also wakes a worker that was stopped.
    stopWorker()
    pageChanges('News')
    await pass(2 * MINUTE)
    expect(shown).toEqual(['Price', 'News'])
  })

  it('announces what changed while no poll came through', async () => {
    clockOffset -= 3 * DAY
    stopWorker()
    pageChanges('Price')
    await pass(30 * MINUTE)
    expect(shown).toEqual([])

    // The browser starts the worker again, for a new tab for example.
    startWorker()
    await pass(3 * MINUTE)
    expect(shown).toEqual(['Price'])
    await pass(20 * MINUTE)
    expect(shown).toEqual(['Price'])
  })

  it('announces what changed while the server did not answer', async () => {
    clockOffset -= 60 * MINUTE
    serverUp = false
    pageChanges('Price')
    // Longer than the clock was set back: its old time has passed again.
    await pass(80 * MINUTE)
    serverUp = true
    await pass(3 * MINUTE)
    expect(shown).toEqual(['Price'])
  })

  describe('does not announce handled changes again', () => {
    /** Waits out the 15 minutes in which a watch stays quiet. */
    async function settle(): Promise<void> {
      await pass(20 * MINUTE)
      shown.length = 0
    }

    it('when the clock is set back into the history of a watch', async () => {
      for (let i = 0; i < 24; i++) {
        pageChanges(`old${i}`, 'w')
        await pass(5 * MINUTE)
      }
      await settle()

      clockOffset -= 80 * MINUTE
      await pass(5 * MINUTE)
      expect(shown).toEqual([])
      pageChanges('real', 'w')
      await pass(3 * MINUTE)
      expect(shown).toEqual(['real'])
      // Nor when the clock reaches the times of the others.
      await pass(100 * MINUTE)
      expect(shown).toEqual(['real'])
    })

    it('when the clock was behind for a single poll', async () => {
      for (let i = 0; i < 24; i++) {
        pageChanges(`old${i}`, `w${i % 4}`)
        await pass(5 * MINUTE)
      }
      await settle()

      clockOffset -= DAY
      polls = 0
      while (polls === 0) await pass(SECOND)
      clockOffset += DAY
      await pass(5 * MINUTE)
      expect(shown).toEqual([])
      pageChanges('real', 'w1')
      await pass(3 * MINUTE)
      expect(shown).toEqual(['real'])
    })

    it('when the clock was behind by more changes than one answer holds', async () => {
      for (let i = 0; i < 140; i++) {
        pageChanges(`old${i}`, `w${i % 4}`)
        await pass(MINUTE)
      }
      await settle()

      clockOffset -= 3 * DAY
      await pass(30 * MINUTE)
      clockOffset += 3 * DAY
      await pass(5 * MINUTE)
      expect(shown).toEqual([])
      pageChanges('real', 'w1')
      await pass(3 * MINUTE)
      expect(shown).toEqual(['real'])
    })
  })
})
