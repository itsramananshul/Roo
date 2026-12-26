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
let skippedAt: number | undefined
const workingChats = new Set<string>()
const stoppedChats: string[] = []
const endedChats = new Map<string, 'completed' | 'failed'>()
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
      recordSkip: async (_id, at) => {
        skippedAt = at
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
    chatAnswer: (conversationId) =>
      endedChats.get(conversationId) === 'completed'
        ? { result: 'done', finalResult: 'done', executionLog: 'done' }
        : undefined,
    chatStatus: (conversationId) =>
      workingChats.has(conversationId)
        ? 'running'
        : endedChats.get(conversationId),
    endChat: async (conversationId) => {
      stoppedChats.push(conversationId)
      return workingChats.delete(conversationId)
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
  skippedAt = undefined
  workingChats.clear()
  endedChats.clear()
  stoppedChats.length = 0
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
    const before = on('2026-06-09')
    expect((await restarted.claim(before)).state).toBe('granted')
    restarted.settle(before)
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

  it('do not come again when it was set back within the same date', async () => {
    const start = new Date(2026, 5, 12).getTime()
    const claims = setUp({ sinceStart: start + 14 * HOUR })
    const today = on('2026-06-12', { startedAt: now })
    await claims.claim(today)
    claims.settle({ ...today, slot: 'daily-1400-2026-06-12' })
    now = start + HOUR
    await claims.forgetFutureRuns()
    now = start + 14 * HOUR
    expect((await claims.claim(on('2026-06-12'))).state).toBe('done')
    const restarted = setUp({ sinceStart: now })
    expect((await restarted.claim(on('2026-06-12'))).state).toBe('done')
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
    const last = claim('b', { patient: false })
    expect((await claims.claim(last)).state).toBe('granted')
    claims.settle(last)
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
    const due = async (profile: string, slotStart: number, more = {}) => {
      const run = claim(profile, {
        slot: `60m-${slotStart}`,
        slotStart,
        ...more,
      })
      const answer = await claims.claim(run)
      // Over at once, so that it does not get in the way of the next one.
      if (answer.state === 'granted') claims.settle(run)
      return answer
    }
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
    const first = claim('a')
    expect((await claims.claim(first)).state).toBe('granted')
    claims.settle(first)

    await claims.announce(claim('a'), [{ jobId: JOB, slot: 'daily-2' }])
    const second = claim('b', { slot: 'daily-2', patient: false })
    expect((await claims.claim(second)).state).toBe('busy')
    await claims.announce(claim('a'), [])
    expect((await claims.claim(second)).state).toBe('granted')
    claims.settle(second)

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

describe('an occurrence that comes due while the last run is going', () => {
  const next = { slot: 'daily-2' }
  const later = { slot: 'daily-3' }
  const byHand = { slot: undefined }

  it('is skipped for good, and the one after it runs', async () => {
    const claims = setUp()
    open(claims, 'a')
    open(claims, 'b')
    const first = claim('a')
    await claims.claim(first)
    expect((await claims.claim(claim('a', next))).state).toBe('skipped')
    // The catch-up at browser start must not take it for a missed run.
    expect(skippedAt).toBe(now)
    claims.settle(first)
    expect((await claims.claim(claim('b', next))).state).toBe('done')
    expect((await claims.claim(claim('b', later))).state).toBe('granted')
  })

  it('is not counted as skipped when it came before an edit of the task', async () => {
    const claims = setUp()
    open(claims, 'a')
    await claims.claim(claim('a'))
    home = 'a'
    homeSince = 5_000
    const old = claim('a', { slot: 'daily-2', slotStart: 4_000 })
    expect((await claims.claim(old)).state).toBe('done')
    expect(skippedAt).toBeUndefined()
    const next = claim('a', { slot: 'daily-3', slotStart: 6_000 })
    expect((await claims.claim(next)).state).toBe('skipped')
    expect(skippedAt).toBe(now)
  })

  it('does not hold up another task', async () => {
    const claims = setUp()
    open(claims, 'a')
    await claims.claim(claim('a'))
    const other = claim('a', { ...next, jobId: 'job-2' })
    expect((await claims.claim(other)).state).toBe('granted')
  })

  it('counts a run started by hand, which is refused beside another', async () => {
    const claims = setUp()
    open(claims, 'a')
    open(claims, 'b')
    const mine = claim('a', byHand)
    await claims.claim(mine)
    expect((await claims.claim(claim('b', byHand))).state).toBe('busy')
    expect((await claims.claim(claim('b'))).state).toBe('skipped')
    claims.settle(mine)
    expect((await claims.claim(claim('b', byHand))).state).toBe('granted')
    expect((await claims.claim(claim('a', byHand))).state).toBe('busy')
  })

  it('is left to the profile the task was made in, at its own time', async () => {
    home = 'a'
    const claims = setUp()
    open(claims, 'a')
    open(claims, 'b')
    const first = claim('a')
    await claims.claim(first)
    expect((await claims.claim(claim('b', next))).state).toBe('busy')
    claims.settle(first)
    expect((await claims.claim(claim('a', next))).state).toBe('granted')
  })

  it('runs when the last run ended but its report got lost', async () => {
    const claims = setUp()
    open(claims, 'a')
    const first = claim('a')
    await claims.claim(first)
    rows.set(first.runId, {
      id: first.runId,
      status: 'failed',
    } as ScheduledJobRunRow)
    expect((await claims.claim(claim('a', next))).state).toBe('granted')
  })

  it('runs when the server restarted during the last run', async () => {
    const before = claim('a')
    rows.set(before.runId, {
      id: before.runId,
      jobId: JOB,
      status: 'running',
    } as ScheduledJobRunRow)
    const claims = setUp()
    open(claims, 'a')
    expect((await claims.claim(claim('a', next))).state).toBe('granted')
  })

  it('waits to see whether a profile that just went away is back', async () => {
    const claims = setUp()
    const disconnect = open(claims, 'a')
    open(claims, 'b')
    await claims.claim(claim('a'))
    disconnect()
    expect((await claims.claim(claim('b', next))).state).toBe('busy')
    await Bun.sleep(GRACE_MS * 2)
    expect(await claims.claim(claim('b', next))).toMatchObject({
      state: 'granted',
      resumed: false,
    })
  })

  it.each([
    ['scheduled', {}, next],
    ['scheduled', {}, byHand],
    ['started by hand', byHand, next],
  ])(
    'carries on with a %s run the agent still works on after its profile closed',
    async (_name, started, after) => {
      const claims = setUp()
      const disconnect = open(claims, 'a')
      open(claims, 'b')
      const first = claim('a', started)
      workingChats.add(first.conversationId)
      await claims.claim(first)
      disconnect()
      await Bun.sleep(GRACE_MS * 2)
      const second = claim('b', after)
      const [resumed, another] = await Promise.all([
        claims.claim(second),
        claims.claim(claim('b', later)),
      ])
      expect(resumed).toMatchObject({
        state: 'granted',
        resumed: true,
        run: { runId: first.runId },
      })
      // It counts as running again at once.
      expect(another.state).toBe('skipped')
      claims.settle({ ...second, runId: first.runId })
      expect((await claims.claim(claim('a', { slot: 'daily-4' }))).state).toBe(
        'granted',
      )
    },
  )
})

describe('a run whose end was never reported', () => {
  const HOUR = 60 * 60_000
  const at = (hour: number) => ({ slot: `hour-${hour}` })
  /** A run by a profile that stays connected and never says how it ended. */
  const started = async (overrides: Partial<RunClaim> = {}) => {
    const claims = setUp()
    open(claims, 'a')
    open(claims, 'b')
    const run = claim('a', { ...at(0), ...overrides })
    await claims.claim(run)
    rows.set(run.runId, {
      id: run.runId,
      jobId: JOB,
      status: 'running',
    } as ScheduledJobRunRow)
    workingChats.add(run.conversationId)
    return { claims, run }
  }
  const endChat = (run: RunClaim, status: 'completed' | 'failed') => {
    workingChats.delete(run.conversationId)
    endedChats.set(run.conversationId, status)
  }

  it.each([
    ['scheduled', {}],
    ['started by hand', { slot: undefined }],
  ])('frees the task once the agent is done (%s)', async (_name, how) => {
    const { claims, run } = await started(how)
    expect((await claims.claim(claim('b', at(1)))).state).toBe('skipped')
    endChat(run, 'completed')
    expect((await claims.claim(claim('b', at(2)))).state).toBe('granted')
    expect(rows.get(run.runId)).toMatchObject({
      status: 'completed',
      result: 'done',
      finalResult: 'done',
      executionLog: 'done',
    })
  })

  it('keeps the answer of an agent whose profile closed before saying so', async () => {
    const claims = setUp()
    const disconnect = open(claims, 'a')
    const run = claim('a')
    await claims.claim(run)
    endChat(run, 'completed')
    disconnect()
    await Bun.sleep(GRACE_MS * 3)
    expect(rows.get(run.runId)).toMatchObject({
      jobId: JOB,
      status: 'completed',
      result: 'done',
      error: null,
    })
  })

  it('shows a run that failed as failed', async () => {
    const { claims, run } = await started()
    endChat(run, 'failed')
    expect((await claims.claim(claim('b', { slot: undefined }))).state).toBe(
      'granted',
    )
    expect(rows.get(run.runId)?.status).toBe('failed')
  })

  it('never frees a run that works for days, whatever its entry says', async () => {
    const { claims, run } = await started()
    for (let hour = 1; hour <= 72; hour++) {
      now += HOUR
      expect((await claims.claim(claim('b', at(hour)))).state).toBe('skipped')
    }
    // Its profile lost the connection to the chat and gave it up.
    rows.set(run.runId, { ...rows.get(run.runId), status: 'failed' } as never)
    expect((await claims.claim(claim('b', at(73)))).state).toBe('skipped')
    expect(rows.get(run.runId)?.status).toBe('failed')
  })

  it('gives a chat time to start, and frees the task when none ever does', async () => {
    const claims = setUp()
    open(claims, 'a')
    const run = claim('a', at(0))
    await claims.claim(run)
    now += 60_000
    expect((await claims.claim(claim('a', at(1)))).state).toBe('skipped')
    now += HOUR
    // It came after all, very late.
    workingChats.add(run.conversationId)
    expect((await claims.claim(claim('a', at(2)))).state).toBe('skipped')
    workingChats.clear()
    expect((await claims.claim(claim('a', at(3)))).state).toBe('granted')
  })

  it('does not bring an old run back when the report comes very late', async () => {
    const { claims, run } = await started()
    endChat(run, 'failed')
    const next = claim('a', at(1))
    await claims.claim(next)
    claims.settle({ ...run, retryInMinutes: 0 })
    claims.settle(next)
    expect(
      (await claims.claim(claim('a', { ...at(0), attempt: 2 }))).state,
    ).toBe('done')
  })

  it('lets its profile retry a failed run', async () => {
    const { claims, run } = await started()
    endChat(run, 'failed')
    rows.set(run.runId, { ...rows.get(run.runId), status: 'failed' } as never)
    const retry = claim('a', { ...at(0), attempt: 2 })
    expect(await claims.claim(retry)).toMatchObject({
      state: 'granted',
      resumed: false,
      run: { runId: retry.runId, attempt: 2 },
    })
  })

  it.each([
    ['its report arrived', true, {}],
    ['its report got lost', false, {}],
    ['it was started by hand', true, { slot: undefined }],
  ])(
    'retries with the agent that still works, not a second one (%s)',
    async (_name, reported, how) => {
      const { claims, run } = await started(how)
      rows.set(run.runId, { ...rows.get(run.runId), status: 'failed' } as never)
      if (reported) claims.settle({ ...run, retryInMinutes: 1, failed: true })
      now += 60_000
      const retry = claim('a', { ...at(0), ...how, attempt: 2 })
      expect(await claims.claim(retry)).toMatchObject({
        state: 'granted',
        resumed: true,
        run: { runId: run.runId, conversationId: run.conversationId },
      })
      expect(rows.get(run.runId)?.status).toBe('running')
    },
  )

  it.each([
    ['its report arrived', true, {}],
    ['its report got lost', false, {}],
    ['it was started by hand', true, { slot: undefined }],
    ['by hand, its report got lost', false, { slot: undefined }],
  ])(
    'takes the answer of an agent that is done instead of a new one (%s)',
    async (_name, reported, how) => {
      const { claims, run } = await started(how)
      rows.set(run.runId, { ...rows.get(run.runId), status: 'failed' } as never)
      endChat(run, 'completed')
      if (reported) claims.settle({ ...run, retryInMinutes: 1, failed: true })
      now += 60_000
      const again = { attempt: 2, retryOf: run.runId }
      const retry = claim('a', { ...at(0), ...how, ...again })
      expect(await claims.claim(retry)).toMatchObject({
        state: 'granted',
        resumed: true,
        run: { runId: run.runId, conversationId: run.conversationId },
      })
    },
  )

  it('does not give an old answer to a new run or to its retry', async () => {
    const { claims, run } = await started({ slot: undefined })
    endChat(run, 'completed')
    claims.settle({ ...run, retryInMinutes: 1, failed: true })
    const next = claim('a', { slot: undefined })
    expect(await claims.claim(next)).toMatchObject({ resumed: false })
    endChat(next, 'failed')
    claims.settle({ ...next, retryInMinutes: 1, failed: true })
    const again = { attempt: 2, retryOf: next.runId }
    const retry = claim('a', { slot: undefined, ...again })
    expect(await claims.claim(retry)).toMatchObject({ resumed: false })
  })

  it.each([
    ['its profile closed', true],
    ['its end got lost', false],
  ])(
    'gives a retry only the answer of the run it retries (%s)',
    async (_name, closes) => {
      const claims = setUp()
      const close = open(claims, 'a')
      open(claims, 'b')
      const older = claim('a', closes ? {} : { slot: undefined })
      await claims.claim(older)
      if (closes) close()
      await Bun.sleep(GRACE_MS * 3)
      endedChats.set(older.conversationId, 'completed')
      const mine = claim('b', { slot: undefined })
      expect(await claims.claim(mine)).toMatchObject({ resumed: false })
      endedChats.set(mine.conversationId, 'failed')
      claims.settle({ ...mine, retryInMinutes: 1, failed: true })
      const again = { attempt: 2, retryOf: mine.runId }
      const retry = claim('b', { slot: undefined, ...again })
      expect(await claims.claim(retry)).toMatchObject({
        resumed: false,
        run: { runId: retry.runId },
      })
    },
  )

  it('ignores the late end from a profile that lost the run to another', async () => {
    const claims = setUp()
    const disconnect = open(claims, 'a')
    open(claims, 'b')
    const run = claim('a')
    await claims.claim(run)
    workingChats.add(run.conversationId)
    disconnect()
    await Bun.sleep(GRACE_MS * 3)
    expect(await claims.claim(claim('b'))).toMatchObject({ resumed: true })
    expect(claims.isHeldByAnother(run.runId, 'a')).toBe(true)
    expect(claims.isHeldByAnother(run.runId, 'b')).toBe(false)
    claims.settle({ ...run, failed: true, retryInMinutes: 1 })
    expect(claims.liveRunIds()).toEqual([run.runId])
  })
})

describe('deleting a task', () => {
  it('ends its live run and leaves other tasks alone', async () => {
    const claims = setUp()
    open(claims, 'a')
    const mine = claim('a')
    const other = claim('a', { jobId: 'job-2' })
    for (const each of [mine, other]) {
      await claims.claim(each)
      workingChats.add(each.conversationId)
    }
    claims.endJob(JOB)
    await Bun.sleep(1)
    expect(stoppedChats).toEqual([mine.conversationId])
  })

  it('ends a run no profile has picked up since its own one closed', async () => {
    const claims = setUp()
    const close = open(claims, 'a')
    const run = claim('a')
    await claims.claim(run)
    workingChats.add(run.conversationId)
    close()
    await Bun.sleep(GRACE_MS * 3)
    expect(stoppedChats).toEqual([])
    claims.endJob(JOB)
    await Bun.sleep(1)
    expect(stoppedChats).toEqual([run.conversationId])
  })
})

describe('stopping a run', () => {
  const running = (run: RunClaim) => {
    rows.set(run.runId, {
      id: run.runId,
      jobId: JOB,
      status: 'running',
    } as ScheduledJobRunRow)
    workingChats.add(run.conversationId)
  }

  it('ends its agent and leaves nothing to retry or to take over', async () => {
    const claims = setUp()
    open(claims, 'a')
    open(claims, 'b')
    const run = claim('a')
    await claims.claim(run)
    running(run)
    expect(await claims.stopRun(run.runId)).toBe(true)
    expect(stoppedChats).toEqual([run.conversationId])
    expect(rows.get(run.runId)).toMatchObject({
      status: 'failed',
      error: 'Cancelled by user',
    })
    expect(claims.stoppedRunIds()).toEqual([run.runId])
    expect((await claims.claim(claim('b'))).state).toBe('done')
    expect((await claims.claim(claim('b', { slot: 'daily-2' }))).state).toBe(
      'granted',
    )
    claims.settle({ ...run, attempt: 1 })
    expect(claims.stoppedRunIds()).toEqual([])
    // Nothing is left to stop.
    expect(await claims.stopRun(run.runId)).toBe(false)
  })

  it('closes a run nobody knows any more', async () => {
    const run = claim('a')
    running(run)
    workingChats.clear()
    const claims = setUp()
    expect(await claims.stopRun(run.runId)).toBe(true)
    expect(rows.get(run.runId)?.status).toBe('failed')
  })

  it('ends the agent of a run the server was not asked about', async () => {
    const claims = setUp()
    const run = claim('a')
    running(run)
    expect(await claims.stopRun(run.runId, run.conversationId)).toBe(true)
    expect(stoppedChats).toEqual([run.conversationId])
  })

  it('leaves a run that ended long ago as it is', async () => {
    const claims = setUp()
    const run = claim('a')
    running(run)
    rows.set(run.runId, {
      ...rows.get(run.runId),
      status: 'completed',
    } as never)
    expect(await claims.stopRun(run.runId)).toBe(false)
    expect(rows.get(run.runId)?.status).toBe('completed')
  })
})

describe('days and a run that is still going', () => {
  const days = (day: string) => ({ slot: `daily-${day}`, day })
  const working = async () => {
    const claims = setUp()
    open(claims, 'a')
    const run = claim('a', days('2026-03-01'))
    await claims.claim(run)
    workingChats.add(run.conversationId)
    return { claims, run }
  }

  it('counts a skipped day, also under another time', async () => {
    const { claims } = await working()
    const next = claim('a', days('2026-03-02'))
    expect((await claims.claim(next)).state).toBe('skipped')
    expect(daysRun?.map(({ day }) => day)).toEqual(['2026-03-01', '2026-03-02'])
  })

  it('notes a day without a run and leaves the working run alone', async () => {
    const { claims, run } = await working()
    claims.settle({ ...run, failed: true })
    const note = claim('a', { ...days('2026-03-02'), noteOnly: true })
    expect(await claims.claim(note)).toMatchObject({
      state: 'granted',
      run: { runId: note.runId },
      resumed: false,
    })
    expect((await claims.claim({ ...note, runId: 'other' })).state).toBe('done')
    expect(claims.liveRunIds()).toEqual([])
    // The next real run still carries on with the agent at work.
    expect(await claims.claim(claim('a', days('2026-03-03')))).toMatchObject({
      run: { runId: run.runId },
      resumed: true,
    })
  })
})
