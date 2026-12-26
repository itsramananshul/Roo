/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { ConversationRunSnapshot } from '../../api/services/conversation-runs'
import type { DayRun, ScheduledJobRunRow } from '../db/schema'
import { logger } from '../logger'
import type { RunAnswer } from './run-answer'
import type { ScheduledJobRunStore } from './run-store'
import type { ScheduledJobStore } from './schedule-store'

/** How long a background worker may be disconnected before its runs count as dead. */
const RECONNECT_GRACE_MS = 10_000
/** How long the profile that owes a retry has it to itself. */
const RETRY_GRACE_MS = 30_000
/** Just after a start, other profiles may still be opening. */
const STARTUP_MS = 45_000
/** How long a granted run may take to start its chat. A chat has no limit. */
const CHAT_START_MS = 2 * 60_000
const MAX_SLOTS_PER_JOB = 100
/** Days a daily job remembers; a flight can go back to the day before. */
const MAX_DAYS_PER_JOB = 7
/** A run this far in the future was before the clock was set back. */
const CLOCK_SET_BACK_MS = 12 * 60 * 60_000

const INTERRUPTED_MESSAGE =
  'Interrupted: the browser closed or restarted during this run'
const STOPPED_MESSAGE = 'Cancelled by user'
const UNREPORTED_MESSAGE = 'This run failed, but its error could not be saved'

/** Written by the server when the profile that knew the reason was gone. */
export const GUESSED_ERRORS: readonly string[] = [
  INTERRUPTED_MESSAGE,
  UNREPORTED_MESSAGE,
]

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
  /** The run that failed, when this is a retry. */
  retryOf?: string
  /** The scheduled occurrence; absent for a run the user started. */
  slot?: string
  /** When that occurrence began. */
  slotStart?: number
  /** The local day of a daily job's occurrence; it runs once on each. */
  day?: string
  /** Another look at an occurrence that a different profile had. */
  again?: boolean
  /** Only takes note that this occurrence did not run; see `RunStart`. */
  noteOnly?: boolean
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
  /**
   * Another profile has it, or should have it first. Ask again later. For a
   * run the user starts: the task is already running.
   */
  | { state: 'busy' }
  /** The task's last run is still going, so this occurrence is left out. */
  | { state: 'skipped' }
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
  /** The profile gave up on it. Its agent may work on without the profile. */
  failed?: boolean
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
  grantedAt: number
  /** Until its row says "running" again after an interruption. */
  reopened?: Promise<void>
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
  jobs: Pick<
    ScheduledJobStore,
    'get' | 'adopt' | 'recordSkip' | 'list' | 'setDaysRun'
  >
  runs: Pick<ScheduledJobRunStore, 'get' | 'upsert'>
  /** What the agent answered in a chat that is completed. */
  chatAnswer?: (conversationId: string) => RunAnswer | undefined
  /**
   * How the chat of a run is doing, even with nobody reading it. Undefined
   * when it has not started.
   */
  chatStatus?: (
    conversationId: string,
  ) => ConversationRunSnapshot['status'] | undefined
  /** Ends the work of the agent in a chat; false when there was none. */
  endChat?: (conversationId: string) => Promise<boolean>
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
 * A task never has two runs side by side: an occurrence that comes due while
 * the last run is live is skipped for good. A run waiting for the user is live;
 * one that ended, was stopped or lost its worker is not. The chat decides, not
 * the report of the profile, which can get lost.
 *
 * Kept in memory on purpose. The chats behind the runs live in this process
 * too, so after a restart there is nothing left to hand over.
 */
export class RunClaims {
  private readonly occurrences = new Map<string, Map<string, Occurrence>>()
  private readonly live = new Map<string, LiveRun>()
  private readonly workers = new Map<string, Worker>()
  private readonly stopped = new Set<string>()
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
    await this.closeEndedRuns(claim.jobId)
    const daysRun = claim.day ? await this.daysRun(claim.jobId) : []
    // No await from here to the end of the decision, or two could be granted.
    const answer = this.decide(claim, home, daysRun)
    if (answer.state === 'skipped') {
      await this.recordSkip(claim.jobId)
      // Left out for good, so the day must not come again in another zone.
      await this.recordDay(claim, daysRun)
    }
    if (claim.noteOnly) {
      await this.recordDay(claim, daysRun)
      return answer
    }
    if (answer.state !== 'granted') return answer

    const { runId } = answer.run
    const live: LiveRun = {
      run: answer.run,
      workerId: claim.workerId,
      jobId: claim.jobId,
      slot: claim.slot,
      grantedAt: this.now(),
    }
    this.live.set(runId, live)
    const worker = this.worker(claim)
    // It can ask before its connection is up, but must connect to keep the run.
    if (worker.connections === 0) this.expectReconnect(worker)
    if (answer.resumed) {
      live.reopened = this.reopenRow(runId)
      await live.reopened
      // The older run takes the place of this occurrence.
      if (claim.slot) await this.recordSkip(claim.jobId)
    }
    await this.recordDay(claim, daysRun)
    return answer
  }

  /**
   * Forgets the runs from before the clock was set back to an earlier day. The
   * same days and hours come again, and must not count as done.
   */
  async forgetFutureRuns(): Promise<void> {
    for (const slots of this.occurrences.values()) this.dropFuture(slots)
    for (const { id, daysRun } of await this.deps.jobs.list()) {
      const past = daysRun?.filter(({ at, day }) => !this.isFuture(at, day))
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
    // It comes late, and the run goes on in the profile that took it over.
    if (this.isHeldByAnother(outcome.runId, outcome.profileId)) return
    const live = this.live.get(outcome.runId)
    this.live.delete(outcome.runId)
    this.stopped.delete(outcome.runId)
    const slots = this.slotsOf(outcome.jobId)
    // Whoever does the task next carries on with this agent.
    const orphaned =
      outcome.failed && live !== undefined && this.isWorking(live.run)
    if (!outcome.slot) {
      if (orphaned || (outcome.failed && live && this.hasAnswer(live.run)))
        this.keepOrphan(slots, live.run, outcome.profileId)
      return
    }
    const known = slots.get(outcome.slot)
    if (known && known.run.runId !== outcome.runId) return
    // Reported late: a newer occurrence has taken its place.
    if (known?.state === 'done') return
    if (known && orphaned) {
      known.state = 'lost'
      return
    }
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

  /** Whether a different profile than the given one is doing the run now. */
  isHeldByAnother(runId: string, profileId: string): boolean {
    const live = this.live.get(runId)
    const holder = live && this.workers.get(live.workerId)
    return holder !== undefined && holder.profileId !== profileId
  }

  /** Runs whose worker is connected, or was a moment ago. */
  liveRunIds(): string[] {
    return [...this.live.keys()]
  }

  /** The live run that streams from this chat, if it is a scheduled one's. */
  runIdOfChat(conversationId: string): string | undefined {
    for (const { run } of this.live.values()) {
      if (run.conversationId === conversationId) return run.runId
    }
    return undefined
  }

  /** Stopped runs whose profile, to which it looks like a failure, may ask. */
  stoppedRunIds(): string[] {
    return [...this.stopped]
  }

  /**
   * Stops a run, whichever profile has it, and frees its task even if nobody
   * has it any more. False when it was over already.
   */
  async stopRun(runId: string, conversationId?: string): Promise<boolean> {
    const row = await this.deps.runs.get(runId)
    const occurrence = this.occurrenceOf(runId)
    const known = this.live.get(runId)?.run ?? occurrence?.run
    // The server does not know a run it could not be asked about beforehand.
    const chat = known?.conversationId || conversationId
    if (row?.status !== 'running' && !this.live.has(runId)) return false
    this.stopped.add(runId)
    try {
      if (chat) await this.endAgent(runId, chat)
    } catch (error) {
      this.stopped.delete(runId)
      throw error
    }
    if (occurrence?.run.runId === runId) occurrence.state = 'done'
    this.live.delete(runId)
    const latest = await this.deps.runs.get(runId)
    if (latest?.status === 'running') {
      await this.deps.runs.upsert({
        ...latest,
        status: 'failed',
        completedAt: this.now(),
        result: STOPPED_MESSAGE,
        error: STOPPED_MESSAGE,
      })
    }
    return true
  }

  /** Forgets a deleted job and ends its runs, which nobody could stop now. */
  endJob(jobId: string): void {
    const ended: RunIdentity[] = []
    for (const { run, state } of this.slotsOf(jobId).values()) {
      if (state === 'lost') ended.push(run)
    }
    for (const live of this.live.values()) {
      if (live.jobId === jobId) ended.push(live.run)
    }
    this.occurrences.delete(jobId)
    for (const { runId, conversationId } of ended) {
      this.endAgent(runId, conversationId).catch((error) =>
        logger.warn('Could not end a run of a deleted scheduled job', {
          jobId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  private occurrenceOf(runId: string): Occurrence | undefined {
    for (const slots of this.occurrences.values()) {
      for (const occurrence of slots.values()) {
        if (occurrence.run.runId === runId) return occurrence
      }
    }
    return undefined
  }

  /** A run may not have reached its chat yet, so this waits for it. */
  private async endAgent(runId: string, conversationId: string): Promise<void> {
    const { endChat } = this.deps
    if (!endChat) return
    while (!(await endChat(conversationId))) {
      const live = this.live.get(runId)
      if (!live || this.isOver(live)) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  /** `day` can also be the name of an occurrence, which ends with its day. */
  private isFuture(at: number, day: string): boolean {
    if (at <= this.now() + CLOCK_SET_BACK_MS) return false
    // Set back within today, which must not come twice.
    const today = new Date(this.now()).toLocaleDateString('sv')
    return !day.endsWith(today)
  }

  private dropFuture(slots: Map<string, Occurrence>): void {
    for (const [slot, { state, run }] of slots) {
      if (state === 'done' && this.isFuture(run.startedAt, slot))
        slots.delete(slot)
    }
  }

  private async daysRun(jobId: string): Promise<DayRun[]> {
    const job = await this.deps.jobs.get(jobId)
    return (job?.daysRun ?? []).filter(({ at, day }) => !this.isFuture(at, day))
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
      if (this.runOf(claim.jobId)) return { state: 'busy' }
      // A run the user starts replaces a retry that is still waiting.
      if (attempt === 1) this.finishIdle(slots, 'retrying', 'running')
      const orphan = this.takeOrphan(slots, claim.retryOf)
      return { state: 'granted', run: orphan ?? run, resumed: !!orphan }
    }

    this.dropFuture(slots)
    const known = slots.get(claim.slot)
    if (known?.state === 'done') return { state: 'done' }
    if (known?.state === 'running' && !this.isNextAttempt(known, claim)) {
      return { state: 'busy' }
    }
    if (!known) {
      if (this.cameBeforeSetUp(claim, home)) return { state: 'done' }
      // Not in this process, or in another time zone.
      const ran = daysRun.some(({ day }) => day === claim.day)
      if (ran && claim.attempt === 1 && !claim.again) return { state: 'done' }
      if (claim.noteOnly) {
        const { profileId } = claim
        slots.set(claim.slot, { run, profileId, state: 'done' })
        return { state: 'granted', run, resumed: false }
      }
      if (this.shouldWaitForAnother(claim, home)) return { state: 'busy' }
    }
    const other = this.runOf(claim.jobId, known?.run.runId)
    if (other) return this.leaveOut(claim.slot, claim, other)
    if (known?.state === 'lost') return this.carryOn(known, claim)
    if (known) {
      const due = (known.retryAt ?? 0) + RETRY_GRACE_MS
      if (known.profileId !== claim.profileId && this.now() < due) {
        return { state: 'busy' }
      }
      this.live.delete(known.run.runId)
      // Doing it again would, say, send the same mail twice.
      if (this.isWorking(known.run) || this.hasAnswer(known.run)) {
        return this.carryOn(known, claim)
      }
      run.attempt = known.run.attempt + 1
    } else {
      const orphan = this.takeOrphan(slots)
      if (orphan) {
        const { profileId } = claim
        slots.set(claim.slot, { run: orphan, profileId, state: 'running' })
        return { state: 'granted', run: orphan, resumed: true }
      }
      // A new occurrence replaces whatever is left of the ones before it.
      this.finishIdle(slots, 'retrying', 'lost', 'running')
    }

    slots.set(claim.slot, { run, profileId: claim.profileId, state: 'running' })
    this.forgetOldest(slots)
    return { state: 'granted', run, resumed: false }
  }

  private carryOn(known: Occurrence, { profileId }: RunClaim): ClaimAnswer {
    known.state = 'running'
    known.profileId = profileId
    return { state: 'granted', run: known.run, resumed: true }
  }

  private forgetOldest(slots: Map<string, Occurrence>): void {
    for (const [slot, { state }] of slots) {
      if (slots.size <= MAX_SLOTS_PER_JOB) break
      if (state === 'done') slots.delete(slot)
    }
  }

  /** Skips an occurrence for good, because the given run is still going. */
  private leaveOut(slot: string, claim: RunClaim, other: LiveRun): ClaimAnswer {
    // Its profile just went away: in a minute it is clear whether it is back.
    if (!this.workers.get(other.workerId)?.connections) return { state: 'busy' }
    const { runId, conversationId, startedAt, attempt, profileId } = claim
    const run = { runId, conversationId, startedAt, attempt }
    this.slotsOf(claim.jobId).set(slot, { run, profileId, state: 'done' })
    return { state: 'skipped' }
  }

  /** The task's live run, other than the given one. */
  private runOf(jobId: string, exceptRunId?: string): LiveRun | undefined {
    return [...this.live.values()].find(
      (live) =>
        live.jobId === jobId &&
        live.run.runId !== exceptRunId &&
        !this.isOver(live),
    )
  }

  private isWorking(run: RunIdentity): boolean {
    return this.deps.chatStatus?.(run.conversationId) === 'running'
  }

  private hasAnswer(run: RunIdentity): boolean {
    return this.deps.chatAnswer?.(run.conversationId) !== undefined
  }

  /**
   * Whether the agent is done, or never began. Asked anew each time, so a chat
   * that starts very late makes its run count again.
   */
  private isOver({ run, grantedAt }: LiveRun): boolean {
    const status = this.deps.chatStatus?.(run.conversationId)
    if (status) return status !== 'running'
    return this.now() - grantedAt > CHAT_START_MS
  }

  /**
   * A run that lost its worker while the agent keeps working on it. The next
   * run of the task carries on with it instead of starting a second agent. A
   * retry also takes the answer of the run it retries, if that is done by now.
   */
  private takeOrphan(
    slots: Map<string, Occurrence>,
    retryOf?: string,
  ): RunIdentity | undefined {
    for (const occurrence of slots.values()) {
      if (occurrence.state !== 'lost') continue
      const { run } = occurrence
      const answered = run.runId === retryOf && this.hasAnswer(run)
      if (!this.isWorking(run) && !answered) continue
      occurrence.state = 'done'
      return run
    }
    return undefined
  }

  /** Remembers a run started by the user, which has no occurrence of its own. */
  private keepOrphan(
    slots: Map<string, Occurrence>,
    run: RunIdentity,
    profileId: string,
  ): void {
    slots.set(run.runId, { run, profileId, state: 'lost' })
  }

  /**
   * The report of a run's end can get lost, which would otherwise hold up the
   * task, and show the run as going, for as long as the profile is open.
   */
  private async closeEndedRuns(jobId: string): Promise<void> {
    for (const [runId, live] of this.live) {
      if (live.jobId !== jobId || this.isWorking(live.run)) continue
      await live.reopened
      const row = await this.deps.runs.get(runId)
      if (row && !live.slot && this.hasAnswer(live.run)) {
        const { profileId = '' } = this.workers.get(live.workerId) ?? {}
        this.keepOrphan(this.slotsOf(jobId), live.run, profileId)
      }
      if (row && row.status !== 'running') this.live.delete(runId)
      else if (row && this.isOver(live)) await this.closeRow(live, row)
    }
  }

  /** Its profile still replaces this if it gets to report the run after all. */
  private async closeRow(
    { run }: LiveRun,
    row: ScheduledJobRunRow,
  ): Promise<void> {
    const completed = this.deps.chatStatus?.(run.conversationId) === 'completed'
    const message = completed ? null : UNREPORTED_MESSAGE
    try {
      await this.deps.runs.upsert({
        ...row,
        status: completed ? 'completed' : 'failed',
        completedAt: this.now(),
        result: message,
        error: message,
        ...this.deps.chatAnswer?.(run.conversationId),
      })
    } catch (error) {
      logger.warn('Could not close an unreported scheduled run', {
        runId: run.runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async recordSkip(jobId: string): Promise<void> {
    try {
      await this.deps.jobs.recordSkip(jobId, this.now())
    } catch (error) {
      logger.warn('Could not record a skipped scheduled run', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** The worker that has the run starts its next attempt; its outcome got lost. */
  private isNextAttempt(known: Occurrence, claim: RunClaim): boolean {
    const live = this.live.get(known.run.runId)
    const same = live
      ? live.workerId === claim.workerId
      : known.profileId === claim.profileId
    return same && claim.attempt > known.run.attempt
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
    const profileId = this.workers.get(workerId)?.profileId ?? ''
    this.workers.delete(workerId)
    for (const [runId, run] of this.live) {
      if (run.workerId !== workerId) continue
      this.live.delete(runId)
      const slots = this.slotsOf(run.jobId)
      const known = run.slot && slots.get(run.slot)
      if (known && known.run.runId === runId && known.state !== 'done') {
        known.state = 'lost'
      }
      if (!run.slot) this.keepOrphan(slots, run.run, profileId)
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
      // The agent can be done although its profile never got to say so.
      const answer = this.deps.chatAnswer?.(run.conversationId)
      await this.deps.runs.upsert({
        // Its worker can be gone before it wrote the row.
        ...(row ?? { id: runId, jobId, startedAt, attempt }),
        completedAt: this.now(),
        ...(answer
          ? { status: 'completed', error: null, ...answer }
          : {
              status: 'failed',
              result: INTERRUPTED_MESSAGE,
              error: INTERRUPTED_MESSAGE,
            }),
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
