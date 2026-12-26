/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { DayRun } from '../db/schema'
import { logger } from '../logger'
import type { ScheduledJobRunStore } from './run-store'
import type { ScheduledJobStore } from './schedule-store'

/** How long a background worker may be disconnected before its runs count as dead. */
const RECONNECT_GRACE_MS = 10_000
/** How long the profile that owes a retry has it to itself. */
const RETRY_GRACE_MS = 30_000
/** Just after a start, other profiles may still be opening. */
const STARTUP_MS = 45_000
const MAX_SLOTS_PER_JOB = 100
/** Days a daily job remembers; a flight can go back to the day before. */
const MAX_DAYS_PER_JOB = 7
/** A run this far in the future was before the clock was set back. */
const CLOCK_SET_BACK_MS = 12 * 60 * 60_000

const INTERRUPTED_MESSAGE =
  'Interrupted: the browser closed or restarted during this run'

/** One background worker of one open browser profile. */
export interface WorkerIdentity {
  /** Stable for a browser profile. */
  profileId: string
  /** New each time the profile's background worker starts. */
  workerId: string
  /** The profile has connected apps or personalization a task may rely on. */
  ownSetup: boolean
}

export interface RunIdentity {
  runId: string
  /** The chat the run streams from, so another profile can pick it up. */
  conversationId: string
  startedAt: number
  attempt: number
}

export interface RunClaim extends WorkerIdentity, RunIdentity {
  jobId: string
  /** The scheduled occurrence; absent for a run the user started. */
  slot?: string
  /** When that occurrence began. */
  slotStart?: number
  /** The local day of a daily job's occurrence; it runs once on each. */
  day?: string
  /** Another look at an occurrence that a different profile had. */
  again?: boolean
  /** This profile asks again before the occurrence is over, so it can wait. */
  patient?: boolean
}

export type ClaimAnswer =
  | {
      state: 'granted'
      /** The run to do; another profile's when `resumed`. */
      run: RunIdentity
      /** Its worker went away: carry on with its chat instead of a new one. */
      resumed: boolean
    }
  /** Another profile has it, or should have it first. Ask again later. */
  | { state: 'busy' }
  /** It ran, a newer occurrence replaced it, or it is not due after an edit. */
  | { state: 'done' }

export interface RunOutcome {
  jobId: string
  slot?: string
  runId: string
  attempt: number
  profileId: string
  /** Set when the run failed and this profile tries again after that long. */
  retryInMinutes?: number
}

interface Occurrence {
  run: RunIdentity
  /** The profile that has the run, or owes its retry. */
  profileId: string
  state: 'running' | 'lost' | 'retrying' | 'done'
  retryAt?: number
}

interface LiveRun {
  run: RunIdentity
  workerId: string
  jobId: string
  slot?: string
}

/** Where a job runs when that profile is open. */
interface Home {
  profileId: string
  /** When the job was last set up there; null if that is not known. */
  since: number | null
}

interface Worker extends WorkerIdentity {
  connections: number
  /** Occurrences it is about to run; see `announce`. */
  upcoming: Set<string>
  lossTimer?: ReturnType<typeof setTimeout>
}

const occurrenceKey = (jobId: string, slot: string) => `${jobId} ${slot}`

interface RunClaimsDeps {
  jobs: Pick<ScheduledJobStore, 'get' | 'adopt' | 'list' | 'setDaysRun'>
  runs: Pick<ScheduledJobRunStore, 'get' | 'upsert'>
  now?: () => number
  reconnectGraceMs?: number
}

/**
 * Decides which open browser profile does a scheduled run.
 *
 * Every open profile runs its own copy of the extension with its own alarms
 * over the same jobs. Each asks here before a run, so one occurrence is one
 * run, and a refused profile keeps asking until the occurrence is done. A
 * worker's connection to the server is its sign of life: when that ends, its
 * runs are recorded as interrupted and the next profile to ask gets them.
 *
 * Kept in memory on purpose. The chats behind the runs live in this process
 * too, so after a restart there is nothing left to hand over.
 */
export class RunClaims {
  private readonly occurrences = new Map<string, Map<string, Occurrence>>()
  private readonly live = new Map<string, LiveRun>()
  private readonly workers = new Map<string, Worker>()
  private readonly interruptions = new Map<string, Promise<void>>()
  private readonly now: () => number
  private readonly startedAt: number

  constructor(private readonly deps: RunClaimsDeps) {
    this.now = deps.now ?? Date.now
    this.startedAt = this.now()
  }

  /** Records a worker's connection. The returned function ends it, once. */
  connect(identity: WorkerIdentity): () => void {
    const worker = this.worker(identity)
    worker.connections++
    clearTimeout(worker.lossTimer)
    let open = true
    return () => {
      if (!open) return
      open = false
      worker.connections--
      if (worker.connections === 0) this.expectReconnect(worker)
    }
  }

  async claim(claim: RunClaim): Promise<ClaimAnswer> {
    const home = await this.homeOf(claim)
    const daysRun = claim.day ? await this.daysRun(claim.jobId) : []
    // No await from here to the end of the decision, or two could be granted.
    const answer = this.decide(claim, home, daysRun)
    if (answer.state !== 'granted') return answer

    const { runId } = answer.run
    this.live.set(runId, {
      run: answer.run,
      workerId: claim.workerId,
      jobId: claim.jobId,
      slot: claim.slot,
    })
    const worker = this.worker(claim)
    // It can ask before its connection is up, but must connect to keep the run.
    if (worker.connections === 0) this.expectReconnect(worker)
    if (answer.resumed) await this.reopenRow(runId)
    await this.recordDay(claim, daysRun)
    return answer
  }

  /**
   * Forgets the runs from before the clock was set back by a day or more. The
   * same days and hours come again, and must not count as done.
   */
  async forgetFutureRuns(): Promise<void> {
    for (const slots of this.occurrences.values()) this.dropFuture(slots)
    for (const { id, daysRun } of await this.deps.jobs.list()) {
      const past = daysRun?.filter(({ at }) => !this.isFuture(at))
      if (past && past.length < (daysRun?.length ?? 0)) {
        await this.deps.jobs.setDaysRun(id, past)
      }
    }
  }

  /**
   * Replaces the list of runs a profile will get to one after another. Of
   * these, the ones whose home it is wait for it, however long that takes.
   */
  async announce(
    identity: WorkerIdentity,
    upcoming: ReadonlyArray<{ jobId: string; slot: string }>,
  ): Promise<void> {
    const worker = this.worker(identity)
    if (worker.connections === 0) this.expectReconnect(worker)
    worker.upcoming = new Set(
      upcoming.map(({ jobId, slot }) => occurrenceKey(jobId, slot)),
    )
    await Promise.all(
      upcoming.map((run) => this.homeOf({ ...identity, ...run })),
    )
  }

  /** Records how a granted run ended. */
  settle(outcome: RunOutcome): void {
    this.live.delete(outcome.runId)
    if (!outcome.slot) return
    const slots = this.slotsOf(outcome.jobId)
    const known = slots.get(outcome.slot)
    if (known && known.run.runId !== outcome.runId) return
    const retrying = outcome.retryInMinutes !== undefined
    slots.set(outcome.slot, {
      run: known?.run ?? {
        runId: outcome.runId,
        conversationId: '',
        startedAt: this.now(),
        attempt: outcome.attempt,
      },
      profileId: outcome.profileId,
      state: retrying ? 'retrying' : 'done',
      retryAt: this.now() + (outcome.retryInMinutes ?? 0) * 60_000,
    })
  }

  /** Runs whose worker is connected, or was a moment ago. */
  liveRunIds(): string[] {
    return [...this.live.keys()]
  }

  forgetJob(jobId: string): void {
    this.occurrences.delete(jobId)
  }

  private isFuture(at: number): boolean {
    return at > this.now() + CLOCK_SET_BACK_MS
  }

  private dropFuture(slots: Map<string, Occurrence>): void {
    for (const [slot, { state, run }] of slots) {
      if (state === 'done' && this.isFuture(run.startedAt)) slots.delete(slot)
    }
  }

  private async daysRun(jobId: string): Promise<DayRun[]> {
    const job = await this.deps.jobs.get(jobId)
    return (job?.daysRun ?? []).filter(({ at }) => !this.isFuture(at))
  }

  private async recordDay(
    { jobId, day }: RunClaim,
    daysRun: DayRun[],
  ): Promise<void> {
    if (!day || daysRun.some((run) => run.day === day)) return
    const days = [...daysRun, { day, at: this.now() }].slice(-MAX_DAYS_PER_JOB)
    try {
      await this.deps.jobs.setDaysRun(jobId, days)
    } catch (error) {
      logger.warn('Could not record the day of a scheduled run', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private decide(
    claim: RunClaim,
    home: Home | null,
    daysRun: DayRun[],
  ): ClaimAnswer {
    const { runId, conversationId, startedAt, attempt } = claim
    const run = { runId, conversationId, startedAt, attempt }
    const slots = this.slotsOf(claim.jobId)
    if (!claim.slot) {
      // A run the user starts replaces a retry that is still waiting.
      if (attempt === 1) this.finishIdle(slots, 'retrying')
      return { state: 'granted', run, resumed: false }
    }

    this.dropFuture(slots)
    const known = slots.get(claim.slot)
    if (known?.state === 'done') return { state: 'done' }
    if (known?.state === 'running' && !this.isNextAttempt(known, claim)) {
      return { state: 'busy' }
    }
    if (known?.state === 'lost') {
      known.state = 'running'
      known.profileId = claim.profileId
      return { state: 'granted', run: known.run, resumed: true }
    }
    if (known) {
      const due = (known.retryAt ?? 0) + RETRY_GRACE_MS
      if (known.profileId !== claim.profileId && this.now() < due) {
        return { state: 'busy' }
      }
      run.attempt = known.run.attempt + 1
    } else {
      if (this.cameBeforeSetUp(claim, home)) return { state: 'done' }
      // Not in this process, or in another time zone.
      const ran = daysRun.some(({ day }) => day === claim.day)
      if (ran && claim.attempt === 1 && !claim.again) return { state: 'done' }
      if (this.shouldWaitForAnother(claim, home)) return { state: 'busy' }
      // A new occurrence replaces whatever is left of the ones before it.
      this.finishIdle(slots, 'retrying', 'lost')
    }

    slots.set(claim.slot, { run, profileId: claim.profileId, state: 'running' })
    for (const [slot, { state }] of slots) {
      if (slots.size <= MAX_SLOTS_PER_JOB) break
      if (state === 'done') slots.delete(slot)
    }
    return { state: 'granted', run, resumed: false }
  }

  /** The worker that has the run starts its next attempt; its outcome got lost. */
  private isNextAttempt(known: Occurrence, claim: RunClaim): boolean {
    return (
      this.live.get(known.run.runId)?.workerId === claim.workerId &&
      claim.attempt > known.run.attempt
    )
  }

  private finishIdle(
    slots: Map<string, Occurrence>,
    ...states: Occurrence['state'][]
  ): void {
    for (const occurrence of slots.values()) {
      if (states.includes(occurrence.state)) occurrence.state = 'done'
    }
  }

  /**
   * The profile whose connected apps and personalization the task was made
   * with. A task from before this was recorded gets the first profile that
   * asks and has any.
   */
  private async homeOf(
    claim: Pick<RunClaim, 'jobId' | 'slot' | 'profileId' | 'ownSetup'>,
  ): Promise<Home | null> {
    if (!claim.slot) return null
    const job = await this.deps.jobs.get(claim.jobId)
    if (job?.homeProfileId) {
      return { profileId: job.homeProfileId, since: job.homeSince }
    }
    if (!job || !claim.ownSetup) return null
    await this.deps.jobs.adopt(claim.jobId, claim.profileId)
    return { profileId: claim.profileId, since: null }
  }

  /**
   * Adding, editing or switching on a job starts its wait again, but only in
   * the profile that does it: the others still have the alarm they had. What
   * such an alarm asks for is not due. A retry belongs to a run that was.
   */
  private cameBeforeSetUp(claim: RunClaim, home: Home | null): boolean {
    return (
      claim.attempt === 1 &&
      claim.slotStart !== undefined &&
      typeof home?.since === 'number' &&
      claim.slotStart <= home.since &&
      // Else the clock was set back since the job was set up.
      home.since <= this.now()
    )
  }

  private shouldWaitForAnother(claim: RunClaim, home: Home | null): boolean {
    if (home?.profileId === claim.profileId) return false
    if (
      home &&
      claim.slot &&
      this.announcedBy(home.profileId, claim.jobId, claim.slot)
    ) {
      return true
    }
    if (!claim.patient) return false
    const others = [...this.workers.values()].filter(
      (worker) =>
        worker.connections > 0 && worker.profileId !== claim.profileId,
    )
    if (!home) return !claim.ownSetup && others.some((each) => each.ownSetup)
    return (
      others.some((worker) => worker.profileId === home.profileId) ||
      this.now() - this.startedAt < STARTUP_MS
    )
  }

  private announcedBy(profileId: string, jobId: string, slot: string): boolean {
    const key = occurrenceKey(jobId, slot)
    return [...this.workers.values()].some(
      (worker) => worker.profileId === profileId && worker.upcoming.has(key),
    )
  }

  private slotsOf(jobId: string): Map<string, Occurrence> {
    const existing = this.occurrences.get(jobId)
    if (existing) return existing
    const slots = new Map<string, Occurrence>()
    this.occurrences.set(jobId, slots)
    return slots
  }

  private worker(identity: WorkerIdentity): Worker {
    const { profileId, workerId, ownSetup } = identity
    const existing = this.workers.get(workerId)
    if (existing) {
      existing.ownSetup = ownSetup
      return existing
    }
    const worker: Worker = {
      profileId,
      workerId,
      ownSetup,
      connections: 0,
      upcoming: new Set(),
    }
    this.workers.set(workerId, worker)
    return worker
  }

  private expectReconnect(worker: Worker): void {
    clearTimeout(worker.lossTimer)
    worker.lossTimer = setTimeout(
      () => this.loseWorker(worker.workerId),
      this.deps.reconnectGraceMs ?? RECONNECT_GRACE_MS,
    )
    worker.lossTimer.unref?.()
  }

  private loseWorker(workerId: string): void {
    this.workers.delete(workerId)
    for (const [runId, run] of this.live) {
      if (run.workerId !== workerId) continue
      this.live.delete(runId)
      const known = run.slot && this.slotsOf(run.jobId).get(run.slot)
      if (known && known.run.runId === runId) known.state = 'lost'
      const recorded = this.interruptRow(run).finally(() =>
        this.interruptions.delete(runId),
      )
      this.interruptions.set(runId, recorded)
    }
  }

  private async interruptRow({ run, jobId }: LiveRun): Promise<void> {
    const { runId, startedAt, attempt } = run
    try {
      const row = await this.deps.runs.get(runId)
      if (row && row.status !== 'running') return
      await this.deps.runs.upsert({
        // Its worker can be gone before it wrote the row.
        ...(row ?? { id: runId, jobId, startedAt, attempt }),
        status: 'failed',
        completedAt: this.now(),
        result: INTERRUPTED_MESSAGE,
        error: INTERRUPTED_MESSAGE,
      })
    } catch (error) {
      logger.warn('Could not record an interrupted scheduled run', {
        runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** Clears "Interrupted" from a run that another profile carries on with. */
  private async reopenRow(runId: string): Promise<void> {
    try {
      await this.interruptions.get(runId)
      const row = await this.deps.runs.get(runId)
      if (row?.status !== 'failed') return
      await this.deps.runs.upsert({
        ...row,
        status: 'running',
        completedAt: null,
        result: null,
        error: null,
      })
    } catch (error) {
      logger.warn('Could not reopen an interrupted scheduled run', {
        runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
