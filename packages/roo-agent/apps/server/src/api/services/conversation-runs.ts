/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import type { BrowserContext } from '@roo/shared/schemas/browser-context'
import type {
  ConversationPanelAssignments,
  ConversationRunStatus,
} from '@roo/shared/schemas/conversation-panels'
import type { UIMessage, UIMessageChunk } from 'ai'
import {
  partsOf,
  type RooNoticeMetadata,
  withoutRooNotice,
} from '../../agent/message-validation'
import { isAnswer } from '../../agent/steering'
import {
  type AskUserBroker,
  askUserBroker,
} from '../../lib/ask-user/ask-user-broker'
import { type RunAnswer, runAnswer } from '../../lib/schedules/run-answer'

export type { ConversationRunStatus } from '@roo/shared/schemas/conversation-panels'

const DEFAULT_PANEL_ASSIGNMENTS_HEARTBEAT_MS = 5_000
/** How long a finished run keeps its chunks and transcript for a late view. */
const DEFAULT_COMPLETED_PAYLOAD_RETENTION_MS = 30_000
/** How long a finished run stays addressable before an idle one is dropped. */
const DEFAULT_FINISHED_RUN_RETENTION_MS = 5 * 60_000

export interface ConversationRunSnapshot {
  conversationId: string
  runId: string
  status: ConversationRunStatus
  messages: UIMessage[]
  chunkCount: number
  /** While running: the first buffered chunk `messages` does not show yet. */
  replayFrom?: number
}

export interface ConversationTabGroupPresentation {
  /** Stable title used if this conversation creates browser tabs. */
  title: string
  /** Stable identity input used to choose a Chrome tab-group color. */
  colorKey: string
}

export interface SteerChannel {
  /**
   * Registers a consumer that is offered each mid-run message as it arrives.
   * Neither chat path registers one: the model path drains the queue at each
   * step, and an ACP run takes it between turns (acpx cannot inject into a
   * live turn). Returning false keeps the message queued.
   */
  register(
    handler: (
      message: string,
    ) => boolean | undefined | Promise<boolean | undefined>,
  ): void
  /**
   * Registers the run's turn interrupter, used by "steer now". It must abort
   * only the turn in flight, never the run, and return true; the run then
   * starts its next turn with the queue as the user message. It returns false
   * when no turn is streaming right now (one is still being prepared, or the
   * last one already ended), and the message then waits in the queue as an
   * ordinary steer.
   */
  onInterrupt(handler: () => boolean): void
}

export interface StartConversationRunInput {
  conversationId: string
  messages: UIMessage[]
  /** Chrome tab ids whose panels should display this run immediately. */
  panelTabIds?: readonly number[]
  /** Scheduled work executes normally but must not open or group visible tabs. */
  panelsVisible?: boolean
  tabGroup?: ConversationTabGroupPresentation
  /** The access mode the run starts in; see setAccessMode. */
  accessMode?: ChatAccessMode
  /** Whether the conversation is kept in the history (not incognito). */
  saved?: boolean
  /** Told what Roo itself says in this run; see tellUser. */
  onNotice?: (markdown: string) => void
  /** Messages queued before this run started, e.g. a chained follow-up turn. */
  steers?: readonly string[]
  createStream: (
    signal: AbortSignal,
    runId: string,
    /** `opensTurn`: the messages end where the next turn's chunks begin. */
    updateMessages: (messages: UIMessage[], opensTurn?: boolean) => boolean,
    steer: SteerChannel,
  ) => ReadableStream<UIMessageChunk> | Promise<ReadableStream<UIMessageChunk>>
  /** Called when an instruction is queued, changed or withdrawn. */
  onQueueChange?: () => void
  /**
   * Called once the run is over, with any instructions that were never folded
   * into it (texts, and the same entries with their ids). The service chains a
   * follow-up turn for a completed run, and keeps them as undelivered history
   * for a stopped or failed one, instead of dropping the user's message.
   */
  onSettled?: (
    status: Exclude<ConversationRunStatus, 'running'>,
    leftovers: string[],
    entries: QueuedSteer[],
  ) => void
}

/** An instruction the agent has not been given yet. */
export interface QueuedSteer {
  id: string
  text: string
  /** The tab the user sent it from; none when it came from the phone. */
  browserContext?: BrowserContext
}

export interface StartedConversationRun {
  runId: string
}

/**
 * One mid-run instruction as the composer shows it. `delivering` means a
 * consumer (the ACP steer handler) is handing it to the CLI right now, so it
 * can no longer be changed; a refused hand-off returns it to `queued`.
 */
export interface PendingSteer {
  id: string
  text: string
  createdAt: number
  updatedAt: number
  state: 'queued' | 'delivering'
}

/**
 * Outcome of editing or cancelling a queued steer. `delivered` and
 * `delivering` are distinct from `not_found` so the route can answer 409 (too
 * late, the agent already has it) rather than 404 (never existed).
 */
export type SteerMutationResult =
  | { ok: true; steer: PendingSteer }
  | { ok: false; reason: 'not_found' | 'delivered' | 'delivering' }

interface SteerEntry extends QueuedSteer {
  createdAt: number
  updatedAt: number
  delivering: boolean
}

/**
 * Outcome of asking the live run to cut its current turn short.
 *
 * - `interrupted`: the turn in flight was aborted (now, or by an earlier
 *   request that is still landing) and the queue becomes the next turn.
 * - `queued`: no turn could be cut short right now; the queue is delivered at
 *   the next model step or turn boundary, exactly like an ordinary steer.
 * - `nothing_queued`: there is no instruction to deliver, so nothing happens.
 * - `not_running`: the conversation has no live run.
 */
export type TurnInterruptOutcome =
  | 'interrupted'
  | 'queued'
  | 'nothing_queued'
  | 'not_running'

/** Outcome of promoting a queued instruction with "steer now". */
export type SteerNowResult =
  | { ok: true; steer: PendingSteer; interrupted: boolean }
  | {
      ok: false
      reason: 'not_running' | 'not_found' | 'delivered' | 'delivering'
    }

/**
 * How many delivered steer ids a conversation remembers. Only needed so a late
 * edit/cancel answers "already delivered" instead of "unknown"; older ids fall
 * back to 404, which the client treats the same way.
 */
const MAX_REMEMBERED_DELIVERED_STEERS = 200

/**
 * A request-scoped capability pinned to the run that authorized a tool call.
 * Its mutations become no-ops after that run finishes or is replaced.
 */
export interface ActiveConversationRun {
  readonly conversationId: string
  readonly runId: string
  readonly startedAt: number
  readonly panelsVisible: boolean
  /**
   * The mode of the turn in flight. Undefined is unknown, and whoever asks
   * must then be as careful as in Auto: it never means Full access.
   */
  readonly accessMode: ChatAccessMode | undefined
  readonly saved: boolean
  readonly tabGroup: ConversationTabGroupPresentation | undefined
  /** Aborts browser work when the user stops this exact run. */
  readonly signal: AbortSignal
  /** Binds tabs created by this run and requests their initial panel open. */
  associateTabs(tabIds: readonly number[]): boolean
  /**
   * Records tabs this run is working in (reading, acting, navigating), which
   * is what makes their glow show. Unlike associateTabs it never changes
   * which conversation a tab's panel displays.
   */
  markWorkingTabs(tabIds: readonly number[]): boolean
  /** True while a tool call of this run (a shell, a build) has no result yet. */
  hasOpenToolCall(): boolean
  /**
   * Adds a message from Roo itself to the reply that is streaming, for what
   * the user must see whatever the agent says. False once the run is over.
   * `atEnd` is for what belongs below the whole reply, not to a tool call.
   */
  tellUser(markdown: string, options?: { atEnd?: boolean }): boolean
  /**
   * Opens a line about what the run is waiting for. It can still grow, and is
   * not saved: once the run goes on, it says nothing any more.
   */
  openStatusLine(text: string): StatusLine | undefined
}

export interface StatusLine {
  add(text: string): void
  end(): void
}

export interface ConversationRunActivity {
  beginChatStream(): void
  endChatStream(): void
}

/** A message from Roo itself, and the tool call it came up in. */
export interface RunNotice {
  text: string
  afterToolCallId?: string
}

interface ConversationRunRecord {
  conversationId: string
  runId: string
  startedAt: number
  status: ConversationRunStatus
  messages: UIMessage[]
  chunks: UIMessageChunk[]
  /**
   * The transcript as the turn in flight began, and how many chunks came
   * before it. A view that joins shows these messages and replays from there;
   * replaying the whole run would repeat the replies they already hold.
   */
  turn?: { messages: UIMessage[]; from: number }
  panelsVisible: boolean
  accessMode: ChatAccessMode | undefined
  saved: boolean
  tabGroup?: ConversationTabGroupPresentation
  /** Tabs this run has worked in; published while it runs, for the glow. */
  workingTabIds: Set<number>
  /** Messages from Roo not yet written into the saved history. */
  notices: RunNotice[]
  onNotice?: StartConversationRunInput['onNotice']
  abortController: AbortController
  reader?: ReadableStreamDefaultReader<UIMessageChunk>
  subscribers: Set<ReadableStreamDefaultController<UIMessageChunk>>
  sawErrorChunk: boolean
  ended: boolean
  deleting: boolean
  activityStarted: boolean
  preparedResolved: boolean
  prepared: Promise<void>
  resolvePrepared: () => void
  finished: Promise<void>
  resolveFinished: () => void
  /** Instructions typed while this run was live and not yet delivered. */
  steers: SteerEntry[]
  /**
   * Ids of steers already handed to the agent, shared across a conversation's
   * successive runs so a follow-up turn built from leftovers still reports
   * them as delivered.
   */
  deliveredSteerIds: Set<string>
  steerHandler?: (
    message: string,
  ) => boolean | undefined | Promise<boolean | undefined>
  /** Aborts the turn in flight for "steer now"; see SteerChannel.onInterrupt. */
  interruptHandler?: () => boolean
  /**
   * True from an accepted "steer now" until the next turn takes the queue.
   * While set, a model step must not drain the queue: the interrupted turn is
   * unwinding, and a steer folded into it would be recorded in its history
   * but never answered, because the next turn would then find the queue empty.
   */
  interruptPending: boolean
  onQueueChange?: () => void
  onSettled?: StartConversationRunInput['onSettled']
  /** The answer a scheduled task reads, kept after the chunks are dropped. */
  answer?: RunAnswer
  retentionTimers: ReturnType<typeof setTimeout>[]
}

interface PanelAssignmentsSubscriber {
  controller: ReadableStreamDefaultController<ConversationPanelAssignments>
  heartbeat?: ReturnType<typeof setInterval>
}

/** Told when a run is over; `tabIds` are the tabs it worked in. */
export type RunEndedListener = (
  conversationId: string,
  tabIds: readonly number[],
) => void

interface ConversationRunsDeps {
  activity?: ConversationRunActivity
  /**
   * Closes the conversation's open ask_user questions when a run ends.
   * Defaults to the process-wide broker.
   */
  askUser?: Pick<AskUserBroker, 'withdrawConversation'> &
    Partial<Pick<AskUserBroker, 'acceptsMessage' | 'holdTakeovers'>>
  /** Lower values heal clients faster at the cost of more loopback traffic. */
  panelAssignmentsHeartbeatMs?: number
  /** How long a finished run keeps its buffered chunks and transcript. */
  completedPayloadRetentionMs?: number
  /** How long a finished run stays addressable before being dropped. */
  finishedRunRetentionMs?: number
}

export class ConversationRunAlreadyActiveError extends Error {
  constructor() {
    super('A conversation run is already active')
    this.name = 'ConversationRunAlreadyActiveError'
  }
}

export class ConversationRunNotFoundError extends Error {
  constructor() {
    super('Conversation run not found')
    this.name = 'ConversationRunNotFoundError'
  }
}

/**
 * Owns execution, replay, cancellation, and the panel projection for every
 * conversation. Panel entries point directly at run records, so status cannot
 * drift between a separate “presence” service and the stream being rendered.
 */
export class ConversationRuns {
  private readonly runs = new Map<string, ConversationRunRecord>()
  private readonly panelByTab = new Map<number, ConversationRunRecord>()
  /** Active tab bindings created by a run, keyed by tab, stable across turns. */
  private readonly autoOpenByTab = new Map<number, string>()
  private readonly panelSubscribers = new Set<PanelAssignmentsSubscriber>()
  private readonly runEndedListeners: RunEndedListener[] = []
  private scheduleRevision = 0

  constructor(private readonly deps: ConversationRunsDeps = {}) {}

  /** Calls `listener` whenever a run completed, failed or was stopped. */
  onRunEnded(listener: RunEndedListener): void {
    this.runEndedListeners.push(listener)
  }

  async start(
    input: StartConversationRunInput,
  ): Promise<StartedConversationRun> {
    const existing = this.runs.get(input.conversationId)
    if (existing?.status === 'running' || existing?.deleting) {
      throw new ConversationRunAlreadyActiveError()
    }
    if (existing) this.clearRetention(existing)

    let resolveFinished!: () => void
    let resolvePrepared!: () => void
    const prepared = new Promise<void>((resolve) => {
      resolvePrepared = resolve
    })
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve
    })
    const record: ConversationRunRecord = {
      conversationId: input.conversationId,
      runId: crypto.randomUUID(),
      startedAt: Date.now(),
      status: 'running',
      messages: [...input.messages],
      chunks: [],
      panelsVisible: input.panelsVisible ?? true,
      accessMode: input.accessMode,
      saved: input.saved ?? false,
      onNotice: input.onNotice,
      // Keep the first useful presentation across turns. If no tab was opened
      // until a later turn, its eventual group still describes the conversation
      // rather than only the latest prompt.
      tabGroup: existing?.tabGroup ?? input.tabGroup,
      // Starts empty every turn: a tab glows only once this run works in it.
      workingTabIds: new Set(),
      notices: [],
      abortController: new AbortController(),
      subscribers: new Set(),
      sawErrorChunk: false,
      ended: false,
      deleting: false,
      activityStarted: false,
      preparedResolved: false,
      prepared,
      resolvePrepared,
      finished,
      resolveFinished,
      steers: (input.steers ?? []).map((text) => newSteerEntry(text)),
      deliveredSteerIds: existing?.deliveredSteerIds ?? new Set(),
      interruptPending: false,
      onQueueChange: input.onQueueChange,
      onSettled: input.onSettled,
      retentionTimers: [],
    }

    // Install before any provider/MCP preparation awaits. This both rejects a
    // concurrent POST and gives loopback MCP calls an authoritative active run.
    this.runs.set(input.conversationId, record)
    this.deps.activity?.beginChatStream()
    record.activityStarted = true
    this.attachInitialPanels(record, input.panelTabIds ?? [])

    try {
      const stream = await input.createStream(
        record.abortController.signal,
        record.runId,
        (messages, opensTurn) =>
          this.updateMessages(
            record.conversationId,
            record.runId,
            messages,
            opensTurn,
          ),
        {
          register: (handler) => {
            record.steerHandler = handler
          },
          onInterrupt: (handler) => {
            record.interruptHandler = handler
          },
        },
      )
      record.reader = stream.getReader()
      // Stream factories publish canonical display messages before returning.
      // Release `/state` hydration only after that handoff is complete.
      this.markPrepared(record)
      if (record.abortController.signal.aborted) {
        await record.reader.cancel(record.abortController.signal.reason)
        await this.finish(record, 'aborted')
      } else {
        void this.pump(record)
      }
      return { runId: record.runId }
    } catch (error) {
      await this.finish(
        record,
        record.abortController.signal.aborted ? 'aborted' : 'failed',
      )
      throw error
    }
  }

  /**
   * Replays buffered chunks, then attaches to the same live ordered stream.
   * `from` is a snapshot's `replayFrom`, to replay only what follows it.
   */
  subscribe(
    conversationId: string,
    runId?: string,
    from = 0,
  ): ReadableStream<UIMessageChunk> {
    const record = this.runs.get(conversationId)
    if (!record || (runId !== undefined && record.runId !== runId)) {
      throw new ConversationRunNotFoundError()
    }
    let subscriber: ReadableStreamDefaultController<UIMessageChunk> | undefined

    return new ReadableStream<UIMessageChunk>({
      start: (controller) => {
        subscriber = controller
        for (const chunk of record.chunks.slice(from)) controller.enqueue(chunk)
        if (record.status === 'running') {
          record.subscribers.add(controller)
        } else {
          controller.close()
        }
      },
      // An HTTP response or panel is only a view. Explicit `stop` is the sole
      // operation allowed to cancel the provider and its browser tool calls.
      cancel: () => {
        if (subscriber) record.subscribers.delete(subscriber)
      },
    })
  }

  /**
   * Streams the complete current assignment set immediately, on each change,
   * and periodically so a client can repair transient browser-side failures.
   */
  subscribePanelAssignments(): ReadableStream<ConversationPanelAssignments> {
    let subscriber: PanelAssignmentsSubscriber | undefined
    return new ReadableStream<ConversationPanelAssignments>({
      start: (controller) => {
        subscriber = { controller }
        this.panelSubscribers.add(subscriber)
        this.enqueuePanelAssignments(subscriber)
        subscriber.heartbeat = setInterval(() => {
          if (subscriber) this.enqueuePanelAssignments(subscriber)
        }, this.deps.panelAssignmentsHeartbeatMs ??
          DEFAULT_PANEL_ASSIGNMENTS_HEARTBEAT_MS)
      },
      cancel: () => {
        if (subscriber) this.removePanelAssignmentsSubscriber(subscriber)
      },
    })
  }

  /** Pins the exact live record so a late tool effect cannot mutate a later run. */
  activeRun(conversationId: string): ActiveConversationRun | undefined {
    const record = this.runs.get(conversationId)
    if (record?.status !== 'running' || record.abortController.signal.aborted) {
      return undefined
    }
    return {
      conversationId: record.conversationId,
      runId: record.runId,
      startedAt: record.startedAt,
      panelsVisible: record.panelsVisible,
      accessMode: record.accessMode,
      saved: record.saved,
      tabGroup: record.tabGroup,
      signal: record.abortController.signal,
      associateTabs: (tabIds) => this.associateTabs(record, tabIds),
      markWorkingTabs: (tabIds) => this.markWorkingTabs(record, tabIds),
      hasOpenToolCall: () => hasOpenToolCall(record.chunks),
      tellUser: (markdown, options) => this.tellUser(record, markdown, options),
      openStatusLine: (text) => this.openStatusLine(record, text),
    }
  }

  /** Every turn of a run calls this first, as its mode can be another one. */
  setAccessMode(conversationId: string, accessMode: ChatAccessMode): void {
    const record = this.liveRecord(conversationId)
    if (record) record.accessMode = accessMode
  }

  /** When the conversation's latest run began, and the mode it was in last. */
  latestRun(
    conversationId: string,
  ): Pick<ActiveConversationRun, 'startedAt' | 'accessMode'> | undefined {
    return this.runs.get(conversationId)
  }

  private tellUser(
    record: ConversationRunRecord,
    markdown: string,
    { atEnd = false }: { atEnd?: boolean } = {},
  ): boolean {
    if (this.liveRecord(record.conversationId) !== record) return false
    const id = `notice-${crypto.randomUUID()}`
    // The blank lines keep it apart where a reader joins the text parts.
    const text = `\n\n${markdown}\n\n`
    record.notices.push({
      text,
      afterToolCallId: atEnd ? undefined : lastToolCallId(record),
    })
    record.onNotice?.(markdown)
    this.publishChunk(record, { type: 'text-start', id })
    this.publishChunk(record, { type: 'text-delta', id, delta: text })
    this.publishChunk(record, { type: 'text-end', id })
    return true
  }

  private openStatusLine(
    record: ConversationRunRecord,
    text: string,
  ): StatusLine | undefined {
    const isLive = () => this.liveRecord(record.conversationId) === record
    if (!isLive()) return undefined
    const id = `status-${crypto.randomUUID()}`
    const add = (delta: string) => {
      if (isLive()) this.publishChunk(record, { type: 'text-delta', id, delta })
    }
    this.publishChunk(record, { type: 'text-start', id })
    add(`\n\n${text}`)
    return {
      add,
      end: () => {
        add('.\n\n')
        if (isLive()) this.publishChunk(record, { type: 'text-end', id })
      },
    }
  }

  /**
   * Roo's messages since the last call, for the history a turn saves: they
   * join the stream here, after the turn's own message has been built.
   */
  takeNotices(conversationId: string): RunNotice[] {
    return this.runs.get(conversationId)?.notices.splice(0) ?? []
  }

  /** Has the history the next turn saves hold these, which an earlier took. */
  keepNotices(conversationId: string, notices: readonly RunNotice[]): void {
    this.runs.get(conversationId)?.notices.unshift(...notices)
  }

  /**
   * Adds an instruction to the run that is already live.
   *
   * Returns false when nothing is running, which lets the caller fall back to
   * an ordinary send. A true result means the message is owned by the live run:
   * it is folded into the next model step or sent as the run's next turn once
   * the current one ends, and the run is never stopped to accept it.
   */
  steer(conversationId: string, message: string): boolean {
    return this.enqueueSteer(conversationId, message) !== undefined
  }

  /**
   * Queues an instruction on the live run and returns it with its id, or
   * undefined when nothing is running or the text is empty.
   *
   * A client-supplied id makes a retried POST idempotent and lets the panel
   * key its optimistic message and the queue chip by the same id.
   */
  enqueueSteer(
    conversationId: string,
    message: string,
    id?: string,
    browserContext?: BrowserContext,
  ): PendingSteer | undefined {
    const record = this.runs.get(conversationId)
    if (
      record?.status !== 'running' ||
      record.deleting ||
      record.abortController.signal.aborted
    ) {
      return undefined
    }
    const text = message.trim()
    if (!text) return undefined
    if (id) {
      const existing = record.steers.find((entry) => entry.id === id)
      if (existing) return toPendingSteer(existing)
      if (record.deliveredSteerIds.has(id)) return undefined
    }
    const entry = newSteerEntry(text, id, browserContext)
    record.steers.push(entry)
    record.onQueueChange?.()
    this.offerSteer(record, entry)
    return toPendingSteer(entry)
  }

  /** Undelivered instructions for the live run, oldest first. */
  listSteers(conversationId: string): PendingSteer[] {
    const record = this.runs.get(conversationId)
    if (record?.status !== 'running') return []
    return record.steers.map(toPendingSteer)
  }

  /** The same with the tabs they were sent from, which clients don't get. */
  queuedSteers(conversationId: string): QueuedSteer[] {
    const record = this.runs.get(conversationId)
    if (record?.status !== 'running') return []
    return record.steers.map(toQueuedSteer)
  }

  /**
   * Rewrites a queued instruction. Refused once a consumer has started
   * delivering it: everything here is synchronous on the event loop, so the
   * check and the write cannot interleave with `takeSteers`.
   */
  editSteer(
    conversationId: string,
    steerId: string,
    text: string,
  ): SteerMutationResult {
    const found = this.findMutableSteer(conversationId, steerId)
    if (!found.ok) return found
    const next = text.trim()
    if (!next) return this.cancelSteer(conversationId, steerId)
    found.entry.text = next
    found.entry.updatedAt = Date.now()
    found.record.onQueueChange?.()
    return { ok: true, steer: toPendingSteer(found.entry) }
  }

  /** Withdraws a queued instruction before the agent sees it. */
  cancelSteer(conversationId: string, steerId: string): SteerMutationResult {
    const found = this.findMutableSteer(conversationId, steerId)
    if (!found.ok) return found
    const index = found.record.steers.indexOf(found.entry)
    if (index >= 0) found.record.steers.splice(index, 1)
    found.record.onQueueChange?.()
    return { ok: true, steer: toPendingSteer(found.entry) }
  }

  /**
   * Removes and returns every instruction queued for the live run. The model
   * path calls this from `prepareStep`, which is what makes a mid-run message
   * reach the very next model step.
   *
   * Empty while a "steer now" interrupt is pending: the queue then belongs to
   * the next turn (`takeTurnSteers`), so a step that still runs while the
   * interrupted turn unwinds cannot swallow it.
   */
  takeSteers(conversationId: string): string[] {
    const record = this.runs.get(conversationId)
    if (!record || record.interruptPending) return []
    return this.markDelivered(record, record.steers.splice(0))
  }

  /**
   * Removes and returns the queue at a turn boundary, as the next turn's user
   * message. This is the hand-off that completes a "steer now" interrupt, so
   * it also clears the pending flag and lets model steps drain again.
   */
  takeTurnSteers(conversationId: string): string[] {
    const record = this.runs.get(conversationId)
    if (!record) return []
    record.interruptPending = false
    return this.markDelivered(record, record.steers.splice(0))
  }

  /**
   * "Steer now": cuts the live run's current turn short so the queued
   * instructions become its next turn right away, instead of waiting for the
   * next model step (native) or the end of the turn (ACP).
   *
   * Only the turn is aborted. The run keeps its id, tab ownership, glow and
   * durable run record, and its turn chain starts the next turn itself. The
   * call is idempotent: a second request while one is landing reports
   * `interrupted` again without aborting anything else. Everything here is
   * synchronous, so it cannot interleave with a step draining the queue.
   */
  interruptTurn(conversationId: string): TurnInterruptOutcome {
    const record = this.liveRecord(conversationId)
    if (!record) return 'not_running'
    if (!record.steers.some((entry) => !entry.delivering)) {
      return 'nothing_queued'
    }
    if (record.interruptPending) return 'interrupted'
    const handler = record.interruptHandler
    if (!handler) return 'queued'
    // Set before the abort: an abort listener must already see the queue as
    // reserved for the next turn.
    record.interruptPending = true
    const askUser = this.deps.askUser ?? askUserBroker
    // A page the user is signing in on stays theirs: only their words say
    // whether they are done, and the agent reads them in the next turn. The
    // abort must not close that card.
    askUser.holdTakeovers?.(conversationId, true)
    let interrupted = false
    try {
      interrupted = handler() === true
    } catch {
      interrupted = false
    }
    if (!interrupted) {
      record.interruptPending = false
      askUser.holdTakeovers?.(conversationId, false)
      return 'queued'
    }
    // The user's new instruction replaces any other question the agent is still
    // waiting on. Without this the agent stayed blocked in ask_user (an ACP
    // agent finishes its open tool call before it honors a cancel), so the
    // steer only arrived after the user also answered the old question.
    try {
      askUser.withdrawConversation(conversationId, { keepHeld: true })
    } catch {
      // Withdrawing cards must not undo the interrupt.
    }
    return 'interrupted'
  }

  /** True while the live run waits for an answer the user may also write. */
  isAwaitingWords(conversationId: string): boolean {
    const askUser = this.deps.askUser ?? askUserBroker
    return askUser.acceptsMessage?.(conversationId) === true
  }

  /** Promotes one queued instruction with "steer now"; see `interruptTurn`. */
  steerNow(conversationId: string, steerId: string): SteerNowResult {
    if (!this.liveRecord(conversationId)) {
      return { ok: false, reason: 'not_running' }
    }
    const found = this.findMutableSteer(conversationId, steerId)
    if (!found.ok) return found
    const outcome = this.interruptTurn(conversationId)
    return {
      ok: true,
      steer: toPendingSteer(found.entry),
      interrupted: outcome === 'interrupted',
    }
  }

  private liveRecord(
    conversationId: string,
  ): ConversationRunRecord | undefined {
    const record = this.runs.get(conversationId)
    if (
      record?.status !== 'running' ||
      record.deleting ||
      record.abortController.signal.aborted
    ) {
      return undefined
    }
    return record
  }

  private findMutableSteer(
    conversationId: string,
    steerId: string,
  ):
    | { ok: true; record: ConversationRunRecord; entry: SteerEntry }
    | { ok: false; reason: 'not_found' | 'delivered' | 'delivering' } {
    const record = this.runs.get(conversationId)
    if (!record) return { ok: false, reason: 'not_found' }
    const entry = record.steers.find((candidate) => candidate.id === steerId)
    if (entry) {
      return entry.delivering
        ? { ok: false, reason: 'delivering' }
        : { ok: true, record, entry }
    }
    return {
      ok: false,
      reason: record.deliveredSteerIds.has(steerId) ? 'delivered' : 'not_found',
    }
  }

  /**
   * Offers a new entry to the registered consumer (ACP). A synchronous answer
   * settles immediately so the model path, whose handler declines at once,
   * never shows a transient `delivering` state that would block an edit.
   */
  private offerSteer(record: ConversationRunRecord, entry: SteerEntry): void {
    const handler = record.steerHandler
    if (!handler) return
    let result: ReturnType<typeof handler>
    try {
      result = handler(entry.text)
    } catch {
      return
    }
    if (!(result instanceof Promise)) {
      if (result === true) this.consumeSteer(record, entry)
      return
    }
    // While the CLI is receiving it the text is in flight and must not change.
    entry.delivering = true
    void result
      .then((consumed) => {
        if (consumed === true) this.consumeSteer(record, entry)
        else entry.delivering = false
      })
      .catch(() => {
        entry.delivering = false
      })
  }

  private consumeSteer(record: ConversationRunRecord, entry: SteerEntry): void {
    const index = record.steers.indexOf(entry)
    // Already taken by `takeSteers` or the settle hand-off: it is delivered
    // either way, and removing it twice would drop a different entry.
    if (index < 0) return
    record.steers.splice(index, 1)
    this.markDelivered(record, [entry])
  }

  private markDelivered(
    record: ConversationRunRecord,
    entries: SteerEntry[],
  ): string[] {
    for (const entry of entries) {
      entry.delivering = false
      record.deliveredSteerIds.add(entry.id)
    }
    // Sets iterate in insertion order, so this trims the oldest ids.
    while (record.deliveredSteerIds.size > MAX_REMEMBERED_DELIVERED_STEERS) {
      const oldest = record.deliveredSteerIds.values().next().value
      if (oldest === undefined) break
      record.deliveredSteerIds.delete(oldest)
    }
    return entries.map((entry) => entry.text)
  }

  /** `error` is what the run ends with when it was not the user who stopped it. */
  async stop(conversationId: string, error?: string): Promise<boolean> {
    const record = this.runs.get(conversationId)
    if (record?.status !== 'running') return false

    // The app waits for a scheduled run's answer. A stream that just closed
    // would look like a broken connection to it, and it would run the task
    // again.
    if (!record.panelsVisible) {
      this.publishChunk(
        record,
        error ? { type: 'error', errorText: error } : { type: 'abort' },
      )
    }
    const reason = new DOMException('Conversation stopped', 'AbortError')
    record.abortController.abort(reason)
    if (!record.reader) {
      // Stopped during setup (agent start, provider/MCP construction). The
      // stream factory still owns unwinding what it built, and start()
      // cancels a stream that arrives after this. But the run is over for
      // the user now: setup may take long or never return, and until finish
      // the run kept reporting 'running', /state waited on it and new
      // messages were refused.
      await this.finish(record, 'aborted')
      return true
    }

    await record.reader.cancel(reason).catch(() => undefined)
    await this.finish(record, 'aborted')
    return true
  }

  async delete(conversationId: string): Promise<boolean> {
    const record = this.runs.get(conversationId)
    if (!record) return false
    // Prevent a replacement turn until late stream construction has unwound.
    record.deleting = true
    // Retire routing before waiting for provider cancellation. Panels must not
    // reattach to a conversation while its asynchronous teardown is unwinding.
    // A deleting run's working tabs are no longer published either.
    let panelsChanged = record.workingTabIds.size > 0
    for (const [tabId, owner] of this.panelByTab) {
      if (owner !== record) continue
      this.panelByTab.delete(tabId)
      this.autoOpenByTab.delete(tabId)
      panelsChanged = true
    }
    if (panelsChanged) this.publishPanelAssignments()
    if (record.status === 'running') await this.stop(conversationId)
    await record.finished
    this.clearRetention(record)
    if (this.runs.get(conversationId) !== record) return false

    this.runs.delete(conversationId)
    return true
  }

  getSnapshot(conversationId: string): ConversationRunSnapshot | undefined {
    const record = this.runs.get(conversationId)
    if (!record) return undefined
    return this.snapshot(record)
  }

  /** Everything a completed run streamed; undefined for any other run. */
  completedChunks(
    conversationId: string,
  ): readonly UIMessageChunk[] | undefined {
    const record = this.runs.get(conversationId)
    return record?.status === 'completed' ? record.chunks : undefined
  }

  /** The answer of a completed run, kept after its chunks are dropped. */
  completedAnswer(conversationId: string): RunAnswer | undefined {
    const record = this.runs.get(conversationId)
    if (record?.status !== 'completed') return undefined
    return record.answer ?? runAnswer(record.chunks)
  }

  /** Conversations with a turn in flight, for list badges and remote views. */
  runningConversationIds(): string[] {
    return [...this.runs.values()]
      .filter((record) => record.status === 'running')
      .map((record) => record.conversationId)
  }

  /**
   * Waits only for provider/agent preparation, never for the full model run.
   * This closes the panel-open race where an immediate mapping precedes loaded
   * conversation history.
   */
  async getPreparedSnapshot(
    conversationId: string,
  ): Promise<ConversationRunSnapshot | undefined> {
    while (true) {
      const record = this.runs.get(conversationId)
      if (!record) return undefined
      await record.prepared
      if (this.runs.get(conversationId) === record) {
        return this.snapshot(record)
      }
    }
  }

  private snapshot(record: ConversationRunRecord): ConversationRunSnapshot {
    const turn = record.status === 'running' ? record.turn : undefined
    return {
      conversationId: record.conversationId,
      runId: record.runId,
      status: record.status,
      messages: [...(turn?.messages ?? record.messages)],
      chunkCount: record.chunks.length,
      ...(turn && { replayFrom: turn.from }),
    }
  }

  updateMessages(
    conversationId: string,
    runId: string,
    messages: UIMessage[],
    opensTurn = false,
  ): boolean {
    const record = this.runs.get(conversationId)
    if (!record || record.runId !== runId) return false
    record.messages = [...messages]
    if (opensTurn) {
      record.turn = { messages: record.messages, from: record.chunks.length }
    }
    return true
  }

  private attachInitialPanels(
    record: ConversationRunRecord,
    requestedTabIds: readonly number[],
  ): void {
    if (!record.panelsVisible) {
      this.publishPanelAssignments()
      return
    }
    const tabIds = new Set(requestedTabIds)
    // A later turn wakes every tab still mapped to this conversation. A tab
    // claimed by another conversation is absent unless explicitly requested.
    for (const [tabId, owner] of this.panelByTab) {
      if (owner.conversationId === record.conversationId) tabIds.add(tabId)
    }
    for (const tabId of tabIds) {
      if (
        this.panelByTab.get(tabId)?.conversationId !== record.conversationId
      ) {
        this.autoOpenByTab.delete(tabId)
      }
      this.panelByTab.set(tabId, record)
    }
    // Published even without tabs: views showing this conversation learn
    // from `runningConversations` that a run started (from the phone, say).
    this.publishPanelAssignments()
  }

  private associateTabs(
    record: ConversationRunRecord,
    tabIds: readonly number[],
  ): boolean {
    if (
      !record.panelsVisible ||
      record.status !== 'running' ||
      record.deleting ||
      record.abortController.signal.aborted ||
      this.runs.get(record.conversationId) !== record
    ) {
      return false
    }

    let changed = false
    for (const tabId of tabIds) {
      if (!Number.isInteger(tabId) || tabId < 0) continue
      if (this.panelByTab.get(tabId) === record) continue
      this.panelByTab.set(tabId, record)
      this.autoOpenByTab.set(tabId, crypto.randomUUID())
      changed = true
    }
    if (changed) this.publishPanelAssignments()
    return true
  }

  private markWorkingTabs(
    record: ConversationRunRecord,
    tabIds: readonly number[],
  ): boolean {
    // Scheduled (invisible) runs show nothing in the browser.
    if (
      !record.panelsVisible ||
      record.status !== 'running' ||
      record.deleting ||
      record.abortController.signal.aborted ||
      this.runs.get(record.conversationId) !== record
    ) {
      return false
    }
    let changed = false
    for (const tabId of tabIds) {
      if (!Number.isInteger(tabId) || tabId < 0) continue
      if (record.workingTabIds.has(tabId)) continue
      record.workingTabIds.add(tabId)
      changed = true
    }
    if (changed) this.publishPanelAssignments()
    return true
  }

  /** Whether a tab still shows this conversation or was opened by its run. */
  hasTabs(conversationId: string): boolean {
    return (
      this.panelTabsOf(conversationId).length > 0 ||
      (this.runs.get(conversationId)?.workingTabIds.size ?? 0) > 0
    )
  }

  /** Tabs whose side panel is routed to this conversation now. */
  panelTabsOf(conversationId: string): number[] {
    const tabIds: number[] = []
    for (const [tabId, record] of this.panelByTab) {
      if (record.conversationId === conversationId) tabIds.push(tabId)
    }
    return tabIds.sort((a, b) => a - b)
  }

  /**
   * A side panel stopped showing its conversation in `tabId` (the user
   * switched it to another one). Routing only: the run may still be working
   * in that tab, and its glow and favicon dot must stay until it is done.
   */
  releasePanelTab(tabId: number): void {
    this.autoOpenByTab.delete(tabId)
    if (this.panelByTab.delete(tabId)) this.publishPanelAssignments()
  }

  /** The tab closed: drop its routing and any run's work in it. */
  removePanelTab(tabId: number): void {
    this.autoOpenByTab.delete(tabId)
    let changed = this.panelByTab.delete(tabId)
    for (const record of this.runs.values()) {
      if (record.workingTabIds.delete(tabId)) changed = true
    }
    if (changed) this.publishPanelAssignments()
  }

  /** The browser replaced a tab: keep its panel routing and work under the new id. */
  replacePanelTab(fromTabId: number, toTabId: number): void {
    if (fromTabId === toTabId) return
    let changed = false
    const record = this.panelByTab.get(fromTabId)
    if (record) {
      this.panelByTab.delete(fromTabId)
      this.panelByTab.set(toTabId, record)
      const autoOpenId = this.autoOpenByTab.get(fromTabId)
      if (autoOpenId) {
        this.autoOpenByTab.delete(fromTabId)
        this.autoOpenByTab.set(toTabId, autoOpenId)
      }
      changed = true
    }
    for (const run of this.runs.values()) {
      if (!run.workingTabIds.delete(fromTabId)) continue
      run.workingTabIds.add(toTabId)
      changed = true
    }
    if (changed) this.publishPanelAssignments()
  }

  private currentPanelAssignments(): ConversationPanelAssignments {
    const workingTabs: ConversationPanelAssignments['workingTabs'] = []
    const runningConversations: ConversationPanelAssignments['runningConversations'] =
      []
    for (const record of this.runs.values()) {
      // A finished run's tabs drop out here, which is what ends their glow.
      if (record.status !== 'running' || record.deleting) continue
      // Every run, scheduled ones too: the list's running badges and a
      // view showing the conversation follow it. Only tabs and glow are
      // kept from scheduled runs.
      runningConversations.push({
        conversationId: record.conversationId,
        runId: record.runId,
      })
      for (const tabId of record.workingTabIds) {
        workingTabs.push({
          tabId,
          conversationId: record.conversationId,
          runId: record.runId,
        })
      }
    }
    return {
      assignments: [...this.panelByTab.entries()]
        .map(([tabId, record]) => ({
          tabId,
          conversationId: record.conversationId,
          runId: record.runId,
          status: record.status,
          ...(this.autoOpenByTab.has(tabId) && {
            autoOpenId: this.autoOpenByTab.get(tabId),
          }),
        }))
        .sort((a, b) => a.tabId - b.tabId),
      // Omitted when empty so an idle payload keeps its original shape.
      ...(workingTabs.length > 0 && {
        workingTabs: workingTabs.sort((a, b) => a.tabId - b.tabId),
      }),
      ...(runningConversations.length > 0 && {
        runningConversations: runningConversations.sort((a, b) =>
          a.conversationId.localeCompare(b.conversationId),
        ),
      }),
      ...(this.scheduleRevision > 0 && {
        scheduleRevision: this.scheduleRevision,
      }),
    }
  }

  /** Has every open profile load the scheduled runs again. */
  announceScheduleChange(): void {
    this.scheduleRevision++
    this.publishPanelAssignments()
  }

  private publishPanelAssignments(): void {
    const assignments = this.currentPanelAssignments()
    for (const subscriber of [...this.panelSubscribers]) {
      this.enqueuePanelAssignments(subscriber, assignments)
    }
  }

  private enqueuePanelAssignments(
    subscriber: PanelAssignmentsSubscriber,
    assignments = this.currentPanelAssignments(),
  ): void {
    try {
      subscriber.controller.enqueue(assignments)
    } catch {
      this.removePanelAssignmentsSubscriber(subscriber)
    }
  }

  private removePanelAssignmentsSubscriber(
    subscriber: PanelAssignmentsSubscriber,
  ): void {
    // The timer belongs to this HTTP stream. Clearing it on cancellation avoids
    // retaining a dead controller and the run graph behind its closure.
    if (subscriber.heartbeat) clearInterval(subscriber.heartbeat)
    this.panelSubscribers.delete(subscriber)
    subscriber.heartbeat = undefined
  }

  private async pump(record: ConversationRunRecord): Promise<void> {
    const reader = record.reader
    if (!reader) return
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.type === 'error') record.sawErrorChunk = true
        this.publishChunk(record, value)
      }
      await this.finish(
        record,
        record.abortController.signal.aborted
          ? 'aborted'
          : record.sawErrorChunk
            ? 'failed'
            : 'completed',
      )
    } catch {
      await this.finish(
        record,
        record.abortController.signal.aborted ? 'aborted' : 'failed',
      )
    } finally {
      reader.releaseLock()
    }
  }

  private publishChunk(
    record: ConversationRunRecord,
    chunk: UIMessageChunk,
  ): void {
    record.chunks.push(chunk)
    for (const subscriber of [...record.subscribers]) {
      try {
        subscriber.enqueue(chunk)
      } catch {
        record.subscribers.delete(subscriber)
      }
    }
  }

  private async finish(
    record: ConversationRunRecord,
    status: Exclude<ConversationRunStatus, 'running'>,
  ): Promise<void> {
    if (record.ended) return
    record.ended = true
    record.status = status
    // A question this run asked has nobody left to receive its answer once
    // the run is over (an agent may have stopped calling ask_user_wait, or
    // its client went away between calls), so its card is withdrawn now
    // rather than left on the side panel and phone.
    try {
      ;(this.deps.askUser ?? askUserBroker).withdrawConversation(
        record.conversationId,
      )
    } catch {
      // Cleanup of cards must not block the run's own teardown.
    }
    // Setup failures have no stream-return point, but panel hydration must still
    // resolve to the visible failed/aborted state instead of hanging forever.
    this.markPrepared(record)
    for (const subscriber of record.subscribers) {
      try {
        subscriber.close()
      } catch {
        // A detached HTTP response may already have closed its controller.
      }
    }
    record.subscribers.clear()

    // Publishing drops this run's working tabs, ending their glow.
    // Always: the run leaves `runningConversations` as well as its tabs.
    this.publishPanelAssignments()
    this.announceRunEnded(record)
    if (status === 'completed') record.answer = runAnswer(record.chunks)
    try {
      if (record.activityStarted) this.deps.activity?.endChatStream()
    } finally {
      this.scheduleRetention(record)
      record.resolveFinished()
    }
    // Chained work belongs to a new run, so it is started after this record is
    // fully settled and can no longer be mistaken for the live one. Only a
    // completed run hands its leftovers on as delivered (they become the next
    // turn); a stopped or failed run's leftovers never reached the agent.
    const remaining = record.steers.splice(0)
    const entries = remaining.map(toQueuedSteer)
    const leftovers =
      status === 'completed'
        ? this.markDelivered(record, remaining)
        : entries.map((entry) => entry.text)
    record.steerHandler = undefined
    record.interruptHandler = undefined
    record.interruptPending = false
    const onSettled = record.onSettled
    record.onSettled = undefined
    if (onSettled) {
      try {
        onSettled(status, leftovers, entries)
      } catch {
        // A failed follow-up must not turn into an unhandled rejection inside
        // stream teardown.
      }
    }
  }

  private announceRunEnded(record: ConversationRunRecord): void {
    // A tab another run is working in too is left to that run's own end.
    const others = [...this.runs.values()].filter(
      (other) => other !== record && other.status === 'running',
    )
    const tabIds = [...record.workingTabIds].filter(
      (tabId) => !others.some((other) => other.workingTabIds.has(tabId)),
    )
    for (const listener of this.runEndedListeners) {
      try {
        listener(record.conversationId, tabIds)
      } catch {
        // Like the cards above: it must not block the run's teardown.
      }
    }
  }

  private scheduleRetention(record: ConversationRunRecord): void {
    const payload = setTimeout(() => {
      if (this.runs.get(record.conversationId) !== record) return
      record.chunks = []
      record.messages = []
      record.turn = undefined
      record.workingTabIds.clear()
      record.steers.length = 0
      // A completed run without its transcript is no longer a state a panel
      // may hydrate from: release its tabs so they open the saved history.
      this.releasePanelBindings(record)
    }, this.deps.completedPayloadRetentionMs ??
      DEFAULT_COMPLETED_PAYLOAD_RETENTION_MS)
    payload.unref?.()
    const evict = setTimeout(() => {
      if (this.runs.get(record.conversationId) !== record) return
      this.runs.delete(record.conversationId)
      this.releasePanelBindings(record)
      record.retentionTimers = []
    }, this.deps.finishedRunRetentionMs ?? DEFAULT_FINISHED_RUN_RETENTION_MS)
    evict.unref?.()
    record.retentionTimers = [payload, evict]
  }

  private releasePanelBindings(record: ConversationRunRecord): void {
    let changed = false
    for (const [tabId, owner] of this.panelByTab) {
      if (owner !== record) continue
      this.panelByTab.delete(tabId)
      this.autoOpenByTab.delete(tabId)
      changed = true
    }
    if (changed) this.publishPanelAssignments()
  }

  private clearRetention(record: ConversationRunRecord): void {
    for (const timer of record.retentionTimers) clearTimeout(timer)
    record.retentionTimers = []
  }

  private markPrepared(record: ConversationRunRecord): void {
    if (record.preparedResolved) return
    record.preparedResolved = true
    record.resolvePrepared()
  }
}

/** Whether the stream has a tool call that was started and not yet answered. */
function hasOpenToolCall(chunks: readonly UIMessageChunk[]): boolean {
  const open = new Set<string>()
  for (const chunk of chunks) {
    switch (chunk.type) {
      case 'tool-input-start':
      case 'tool-input-available':
        open.add(chunk.toolCallId)
        break
      case 'tool-output-available':
        // A preliminary output is progress of a call that is still running.
        if (!chunk.preliminary) open.delete(chunk.toolCallId)
        break
      case 'tool-output-error':
      case 'tool-output-denied':
        open.delete(chunk.toolCallId)
        break
    }
  }
  return open.size > 0
}

function lastToolCallId(record: ConversationRunRecord): string | undefined {
  const call = record.chunks.findLast(
    (chunk) => chunk.type === 'tool-input-available',
  )
  return call?.type === 'tool-input-available' ? call.toolCallId : undefined
}

/**
 * `messages` with Roo's own messages added to the last reply, where the user
 * saw them: after the tool call they came up in. Tool calls made together
 * stay together, so a model provider gets them back as one step. Without a
 * reply they are a message of their own.
 */
export function withNotices(
  messages: UIMessage[],
  notices: readonly RunNotice[],
): UIMessage[] {
  const reply = messages.at(-1)
  if (notices.length === 0 || !reply) return messages
  if (reply.role !== 'assistant') return [...messages, noticeMessage(notices)]
  const parts = [...reply.parts]
  for (const { text, afterToolCallId } of notices) {
    let at = parts.findIndex(
      (part) => 'toolCallId' in part && part.toolCallId === afterToolCallId,
    )
    if (at < 0) at = parts.length
    while (at < parts.length && 'toolCallId' in parts[at]) at++
    if (parts[at]?.type === 'step-start') at++
    parts.splice(at, 0, { type: 'text', text, state: 'done' })
  }
  const metadata = isAnswer(reply)
    ? reply.metadata
    : { ...(reply.metadata as object | undefined), ...ROO_NOTICE }
  return [
    ...messages.slice(0, -1),
    { ...reply, parts, ...(metadata !== undefined && { metadata }) },
  ]
}

const ROO_NOTICE: RooNoticeMetadata = { rooNotice: true }

/** A message from Roo itself, where there is no reply it can join. */
export function noticeMessage(notices: readonly RunNotice[]): UIMessage {
  return {
    id: crypto.randomUUID(),
    role: 'assistant',
    metadata: ROO_NOTICE,
    parts: notices.map(({ text }) => ({ type: 'text', text, state: 'done' })),
  }
}

/** What Roo said in a message that holds nothing the agent has said. */
export function noticesIn(message: UIMessage): RunNotice[] {
  const own = new Set(partsOf(withoutRooNotice(message)))
  return partsOf(message).flatMap((part) =>
    part.type === 'text' && !own.has(part) ? [{ text: part.text }] : [],
  )
}

function newSteerEntry(
  text: string,
  id?: string,
  browserContext?: BrowserContext,
): SteerEntry {
  const now = Date.now()
  return {
    id: id ?? crypto.randomUUID(),
    text,
    createdAt: now,
    updatedAt: now,
    delivering: false,
    ...(browserContext && { browserContext }),
  }
}

function toQueuedSteer({ id, text, browserContext }: SteerEntry): QueuedSteer {
  return { id, text, ...(browserContext && { browserContext }) }
}

function toPendingSteer(entry: SteerEntry): PendingSteer {
  return {
    id: entry.id,
    text: entry.text,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    state: entry.delivering ? 'delivering' : 'queued',
  }
}
