import { beforeEach, describe, expect, it } from 'bun:test'
import type {
  DayRun,
  ScheduledJobRow,
  ScheduledJobRunRow,
} from '../../../src/lib/db/schema'
import { type RunClaim, RunClaims } from '../../../src/lib/schedules/run-claims'

const JOB = 'job-1'
const GRACE_MS = 20
let now = 0
let home: string | null = null
let homeSince: number | null = null
let daysRun: DayRun[] | null = null
const rows = new Map<string, ScheduledJobRunRow>()

const job = () =>
  ({ id: JOB, homeProfileId: home, homeSince, daysRun }) as ScheduledJobRow

function setUp({ sinceStart = 60 * 60_000 } = {}) {
  now = 0
  const claims = new RunClaims({
    jobs: {
      get: async () => job(),
      list: async () => [job()],
      setDaysRun: async (_id, days) => {
        daysRun = days
      },
      adopt: async (_id, profileId) => {
        home ??= profileId
      },
    },
    runs: {
      get: async (id) => rows.get(id) ?? null,
      upsert: async (row) => {
        const saved = { ...rows.get(row.id), ...row } as ScheduledJobRunRow
        rows.set(row.id, saved)
        return saved
      },
    },
    now: () => now,
    reconnectGraceMs: GRACE_MS,
  })
  now = sinceStart
  return claims
}

let nextRun = 0
const claim = (
  profile: string,
  overrides: Partial<RunClaim> = {},
): RunClaim => ({
  profileId: profile,
  workerId: `${profile}-worker`,
  ownSetup: false,
  jobId: JOB,
  slot: 'daily-1',
  runId: `run-${++nextRun}`,
  conversationId: crypto.randomUUID(),
  startedAt: now,
  attempt: 1,
  patient: true,
  ...overrides,
})
const open = (claims: RunClaims, profile: string, ownSetup = false) =>
  claims.connect({
    profileId: profile,
    workerId: `${profile}-worker`,
    ownSetup,
  })

beforeEach(() => {
  home = null
  homeSince = null
  daysRun = null
  rows.clear()
})

describe('the local days of a daily job', () => {
  const HOUR = 60 * 60_000
  const on = (day: string, overrides: Partial<RunClaim> = {}) =>
    claim('a', { slot: `daily-1400-${day}`, day, ...overrides })

  it('have one run each, also after a restart', async () => {
    expect((await setUp().claim(on('2026-06-10'))).state).toBe('granted')
    const restarted = setUp()
    expect((await restarted.claim(on('2026-06-10'))).state).toBe('done')
    expect((await restarted.claim(on('2026-06-09'))).state).toBe('granted')
    expect((await restarted.claim(on('2026-06-11'))).state).toBe('granted')
    expect(daysRun?.map(({ day }) => day)).toEqual([
      '2026-06-10',
      '2026-06-09',
      '2026-06-11',
    ])
  })

  it('leave room for the retry and the take-over of a run', async () => {
    await setUp().claim(on('2026-06-10'))
    const retry = on('2026-06-10', { attempt: 2 })
    expect((await setUp().claim(retry)).state).toBe('granted')
    const again = on('2026-06-10', { again: true })
    expect((await setUp().claim(again)).state).toBe('granted')
    expect(daysRun).toHaveLength(1)
  })

  it('come again when the clock was set back by days', async () => {
    const claims = setUp({ sinceStart: 48 * HOUR })
    const ahead = on('2026-06-12')
    await claims.claim(ahead)
    claims.settle({ ...ahead, slot: 'daily-1400-2026-06-12' })
    now = HOUR
    await claims.forgetFutureRuns()
    now = 48 * HOUR
    expect((await claims.claim(on('2026-06-12'))).state).toBe('granted')
  })

  it('do not come again when it was set back by an hour', async () => {
    const claims = setUp({ sinceStart: 48 * HOUR })
    await claims.claim(on('2026-06-12'))
    now = 47 * HOUR
    await claims.forgetFutureRuns()
    const restarted = setUp({ sinceStart: 48 * HOUR })
    expect((await restarted.claim(on('2026-06-12'))).state).toBe('done')
  })

  it('count for a job set up while the clock was ahead', async () => {
    home = 'a'
    homeSince = 100 * HOUR
    const slotStart = 40 * HOUR
    const claims = setUp({ sinceStart: 40 * HOUR })
    const answer = await claims.claim(on('2026-06-10', { slotStart }))
    expect(answer.state).toBe('granted')
  })
})

describe('scheduled run claims', () => {
  it('gives an occurrence to one of two that ask together', async () => {
    const claims = setUp()
    open(claims, 'a')
    open(claims, 'b')
    const answers = await Promise.all([
      claims.claim(claim('a')),
      claims.claim(claim('b')),
    ])
    expect(answers.map((answer) => answer.state).sort()).toEqual([
      'busy',
      'granted',
    ])
  })

  it('keeps a run through a short reconnect and hands it over after a loss', async () => {
    const claims = setUp()
    const disconnect = open(claims, 'a')
    const mine = claim('a')
    await claims.claim(mine)
    disconnect()
    const again = open(claims, 'a')
    await Bun.sleep(GRACE_MS * 2)
    expect((await claims.claim(claim('b'))).state).toBe('busy')

    again()
    await Bun.sleep(GRACE_MS * 2)
    expect(claims.liveRunIds()).toEqual([])
    // It went away before it wrote the row, which would leave no trace.
    expect(rows.get(mine.runId)).toMatchObject({ jobId: JOB, status: 'failed' })
    expect(await claims.claim(claim('b'))).toMatchObject({
      state: 'granted',
      resumed: true,
      run: { runId: mine.runId, conversationId: mine.conversationId },
    })
    expect(rows.get(mine.runId)).toMatchObject({
      status: 'running',
      error: null,
    })
  })

  it('counts a run as lost when its worker never connects', async () => {
    const claims = setUp()
    await claims.claim(claim('a'))
    await Bun.sleep(GRACE_MS * 2)
    expect((await claims.claim(claim('b'))).state).toBe('granted')
  })

  it('leaves a finished row alone when its worker goes away', async () => {
    const claims = setUp()
    const disconnect = open(claims, 'a')
    const mine = claim('a')
    await claims.claim(mine)
    rows.set(mine.runId, {
      id: mine.runId,
      status: 'completed',
    } as ScheduledJobRunRow)
    disconnect()
    await Bun.sleep(GRACE_MS * 2)
    expect(rows.get(mine.runId)?.status).toBe('completed')
  })

  it('keeps a retry for the profile that owes it, then for anyone', async () => {
    const claims = setUp()
    open(claims, 'a')
    const first = claim('a')
    await claims.claim(first)
    claims.settle({ ...first, retryInMinutes: 5 })
    expect((await claims.claim(claim('b'))).state).toBe('busy')
    now += 6 * 60_000
    const retry = await claims.claim(claim('b'))
    expect(retry).toMatchObject({ state: 'granted', run: { attempt: 2 } })
    expect((await claims.claim(claim('a', { attempt: 2 }))).state).toBe('busy')
  })

  it('starts the next attempt when the report of the last one got lost', async () => {
    const claims = setUp()
    open(claims, 'a')
    await claims.claim(claim('a'))
    expect((await claims.claim(claim('a'))).state).toBe('busy')
    expect((await claims.claim(claim('a', { attempt: 2 }))).state).toBe(
      'granted',
    )
  })

  it('replaces a waiting retry by the next occurrence or a run by hand', async () => {
    const claims = setUp()
    open(claims, 'a')
    for (const [slot, next] of [
      ['30m-0', { slot: '30m-1800000' }],
      ['30m-3600000', { slot: undefined }],
    ] as const) {
      const first = claim('a', { slot })
      await claims.claim(first)
      claims.settle({ ...first, retryInMinutes: 1 })
      const replacement = claim('b', next)
      expect((await claims.claim(replacement)).state).toBe('granted')
      claims.settle(replacement)
      expect((await claims.claim(claim('a', { slot, attempt: 2 }))).state).toBe(
        'done',
      )
    }
  })

  it('waits for the open profile a task was made in while there is time', async () => {
    home = 'a'
    const claims = setUp()
    const disconnect = open(claims, 'a')
    expect((await claims.claim(claim('b'))).state).toBe('busy')
    expect((await claims.claim(claim('b', { patient: false }))).state).toBe(
      'granted',
    )
    disconnect()
    expect((await claims.claim(claim('b', { slot: 'daily-2' }))).state).toBe(
      'granted',
    )
  })

  it('gives nobody an occurrence from before the task was set up', async () => {
    home = 'a'
    homeSince = 5_000
    const claims = setUp()
    const disconnect = open(claims, 'a')
    const due = (profile: string, slotStart: number, more = {}) =>
      claims.claim(
        claim(profile, { slot: `60m-${slotStart}`, slotStart, ...more }),
      )
    for (const patient of [true, false]) {
      expect((await due('b', 5_000, { patient })).state).toBe('done')
      expect((await due('b', 4_000, { patient })).state).toBe('done')
      expect((await due('a', 4_000, { patient })).state).toBe('done')
    }
    // A retry belongs to a run that was due.
    expect((await due('a', 3_000, { attempt: 2 })).state).toBe('granted')
    expect((await due('b', 5_001)).state).toBe('busy')
    expect((await due('a', 5_001)).state).toBe('granted')
    // Its profile being closed does not make one due either.
    disconnect()
    expect((await due('b', 5_000)).state).toBe('done')
    expect((await due('b', 6_000)).state).toBe('granted')
  })

  it('hands over a run that was going when the task was edited', async () => {
    home = 'a'
    const claims = setUp()
    const disconnect = open(claims, 'a')
    const mine = claim('a', { slotStart: 1_000 })
    await claims.claim(mine)
    homeSince = 2_000
    disconnect()
    await Bun.sleep(GRACE_MS * 2)
    expect(await claims.claim(claim('b', { slotStart: 1_000 }))).toMatchObject({
      state: 'granted',
      resumed: true,
      run: { runId: mine.runId },
    })
  })

  it('waits for that profile to open just after a start', async () => {
    home = 'a'
    const claims = setUp({ sinceStart: 1_000 })
    expect((await claims.claim(claim('b'))).state).toBe('busy')
    now += 60_000
    expect((await claims.claim(claim('b'))).state).toBe('granted')
  })

  it('makes the first profile with its own setup the home of an older task', async () => {
    const claims = setUp()
    open(claims, 'a', true)
    open(claims, 'b')
    expect((await claims.claim(claim('b'))).state).toBe('busy')
    expect(home).toBeNull()
    const answer = await claims.claim(claim('a', { ownSetup: true }))
    expect(answer.state).toBe('granted')
    expect(home as string | null).toBe('a')
  })

  it('keeps announced runs for the home profile until it gets to them', async () => {
    const claims = setUp()
    const disconnect = open(claims, 'a', true)
    open(claims, 'b', true)
    const runs = [{ jobId: JOB, slot: 'daily-1' }]
    const other = () => claims.claim(claim('b', { patient: false }))
    // An older task has no home yet; announcing it gives it one.
    await claims.announce(claim('a', { ownSetup: true }), runs)
    expect(home as string | null).toBe('a')
    expect((await other()).state).toBe('busy')
    expect((await claims.claim(claim('a'))).state).toBe('granted')

    await claims.announce(claim('a'), [{ jobId: JOB, slot: 'daily-2' }])
    const second = claim('b', { slot: 'daily-2', patient: false })
    expect((await claims.claim(second)).state).toBe('busy')
    await claims.announce(claim('a'), [])
    expect((await claims.claim(second)).state).toBe('granted')

    await claims.announce(claim('a'), [{ jobId: JOB, slot: 'daily-3' }])
    disconnect()
    await Bun.sleep(GRACE_MS * 2)
    expect((await claims.claim(claim('b', { slot: 'daily-3' }))).state).toBe(
      'granted',
    )
  })

  it('does not hold back the home profile for one that announced its runs', async () => {
    home = 'a'
    const claims = setUp()
    open(claims, 'b')
    await claims.announce(claim('b'), [{ jobId: JOB, slot: 'daily-1' }])
    expect((await claims.claim(claim('a'))).state).toBe('granted')
  })
})
