import {
  type ConversationPanelAssignment,
  type ConversationPanelAssignments,
  ConversationPanelAssignmentsSchema,
  type ConversationRunning,
} from '@roo/shared/schemas/conversation-panels'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import type { GlowMessage } from '@/entrypoints/glow.content/GlowMessage'
import type { ThisWorker } from '../schedules/thisWorker'
import type {
  ConversationGlowTabs,
  ConversationPanelViews,
} from './conversationPanelStorage'
import { stallGuard, watchActivity } from './streamKeepalive'

export interface ConversationPanelBrokerErrorContext {
  phase: 'stream' | 'open-panel' | 'completion-effect' | 'glow'
  tabId?: number
}

export interface ConversationPanelBrokerDeps {
  resolveServerUrl(): Promise<string>
  /**
   * Who this worker is. The server takes the panel stream as the sign that it
   * is alive, and gives its scheduled runs to another profile when it ends.
   */
  identify?(): Promise<ThisWorker>
  fetch(input: string, init: RequestInit): Promise<Response>
  getTab(tabId: number): Promise<{ id?: number; windowId: number }>
  openPanel(target: { tabId: number; windowId: number }): Promise<void>
  readViews(): Promise<ConversationPanelViews>
  writeViews(views: ConversationPanelViews): Promise<void>
  /** Persisted glow state; without it the glow table lives in memory only. */
  readGlow?(): Promise<ConversationGlowTabs>
  writeGlow?(glow: ConversationGlowTabs): Promise<void>
  /**
   * Publishes the conversations with a run in flight to views, written only
   * when the set changes (heartbeats repeat it every few seconds).
   */
  writeRunning?(running: ConversationRunning[]): Promise<void>
  /**
   * Publishes the deleted conversations to views, written only when the list
   * changes (heartbeats repeat it every few seconds).
   */
  writeDeleted?(deleted: string[]): Promise<void>
  /**
   * The server may have changed the scheduled runs by itself: on each new
   * connection, as nobody listened before, and whenever it says so.
   */
  onScheduleChange?(): Promise<void>
  sendGlow(tabId: number, message: GlowMessage): Promise<void> | void
  hasShownConfetti(): Promise<boolean>
  markConfettiShown(): Promise<void>
  reportError?(
    error: unknown,
    context: ConversationPanelBrokerErrorContext,
  ): void
  wait?(milliseconds: number, signal: AbortSignal): Promise<void>
  /**
   * How long the panel stream may deliver nothing before it is treated as
   * dead and reconnected. The server heartbeats every 5 s; a half-open socket
   * (sleep, network change) never ends the read on its own.
   */
  streamStallMs?: number
}

/**
 * Bridges server conversation state into browser UI routing. It is the only
 * extension component that opens panels or mutates tab-to-conversation state;
 * React panels merely render the mapping it publishes.
 */
const MAX_RECENTLY_UNLIT = 100
const DEFAULT_STREAM_STALL_MS = 20_000

export class ConversationPanelBroker {
  private views: ConversationPanelViews = {}
  /**
   * Glow follows the tabs a running run works in (the server's `workingTabs`),
   * not panel routing: the tab a message was sent from glows only once the
   * agent actually works there, and a tab from an earlier turn not at all.
   */
  private glow: ConversationGlowTabs = {}
  private running: ConversationRunning[] = []
  /** The running set last written; undefined until the first write. */
  private writtenRunning: string | undefined
  /** The deleted list last written; playing back an empty list is a no-op. */
  private writtenDeleted = '[]'
  /**
   * Tabs recently switched off, with the conversation that lit them, so a
   * later load can repeat an "off" the page may have missed (it was loading
   * when the message went out). Memory only, and bounded.
   */
  private readonly recentlyUnlit = new Map<number, string>()
  private loadPromise: Promise<void> | undefined
  private loopPromise: Promise<void> | undefined
  private connectAbort: AbortController | undefined
  private stopped = true
  private reconciliation: Promise<void> = Promise.resolve()
  private readonly closedTabs = new Set<number>()

  constructor(private readonly deps: ConversationPanelBrokerDeps) {}

  start(): Promise<void> {
    if (this.loopPromise) return this.loopPromise
    this.stopped = false
    this.loopPromise = this.runReconnectLoop().finally(() => {
      this.loopPromise = undefined
    })
    return this.loopPromise
  }

  stop(): void {
    this.stopped = true
    this.connectAbort?.abort()
  }

  /** Makes local storage and browser effects match one complete assignment set. */
  reconcile(assignments: ConversationPanelAssignments): Promise<void> {
    const next = this.reconciliation
      .catch(() => undefined)
      .then(() => this.applyAssignments(assignments))
    this.reconciliation = next
    return next
  }

  /** Remove closed tabs locally and on the server, without stopping their agent. */
  async removeTab(tabId: number): Promise<void> {
    this.closedTabs.add(tabId)
    const cleaned = this.reconciliation
      .catch(() => undefined)
      .then(async () => {
        // A tab-close event can wake a cold worker before the SSE connection.
        // Load retained open receipts before constructing the remaining table.
        await this.ensureLoaded()
        await this.applyAssignments({
          assignments: Object.values(this.views),
          workingTabs: Object.entries(this.glow).map(([tabId, lit]) => ({
            tabId: Number(tabId),
            ...lit,
          })),
          // A tab closing changes no run.
          runningConversations: this.running,
        })
      })
    this.reconciliation = cleaned
    await cleaned
    const serverUrl = await this.deps.resolveServerUrl()
    const response = await this.deps.fetch(
      `${serverUrl}/chat/panels/${tabId}`,
      { method: 'DELETE' },
    )
    if (!response.ok)
      throw new Error(`Panel cleanup failed (${response.status})`)
  }

  /** A tab replaced by the browser keeps its panel routing and glow under the new id. */
  async replaceTab(addedTabId: number, removedTabId: number): Promise<void> {
    if (addedTabId === removedTabId) return
    const work = this.reconciliation
      .catch(() => undefined)
      .then(async () => {
        await this.ensureLoaded()
        const removedKey = String(removedTabId)
        const addedKey = String(addedTabId)
        const view = this.views[removedKey]
        if (view) {
          const nextViews = {
            ...this.views,
            [addedKey]: { ...view, tabId: addedTabId },
          }
          delete nextViews[removedKey]
          await this.deps.writeViews(nextViews)
          this.views = nextViews
        }
        const glow = this.glow[removedKey]
        if (glow) {
          const nextGlow = { ...this.glow, [addedKey]: glow }
          delete nextGlow[removedKey]
          await this.deps.writeGlow?.(nextGlow)
          this.glow = nextGlow
        }
        const unlit = this.recentlyUnlit.get(removedTabId)
        if (unlit !== undefined) {
          this.recentlyUnlit.delete(removedTabId)
          this.recentlyUnlit.set(addedTabId, unlit)
        }
        // Assignments already in flight carry the old id and must not bring it back.
        this.closedTabs.add(removedTabId)
        this.closedTabs.delete(addedTabId)
        const serverUrl = await this.deps.resolveServerUrl()
        const response = await this.deps.fetch(
          `${serverUrl}/chat/panels/replace`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              fromTabId: removedTabId,
              toTabId: addedTabId,
            }),
          },
        )
        if (!response.ok)
          throw new Error(`Panel replace failed (${response.status})`)
      })
    this.reconciliation = work
    await work
  }

  private async applyAssignments(
    assignments: ConversationPanelAssignments,
  ): Promise<void> {
    await this.ensureLoaded()

    const previous = this.views
    const next = Object.fromEntries(
      assignments.assignments
        .filter((assignment) => !this.closedTabs.has(assignment.tabId))
        .map((assignment) => [
          String(assignment.tabId),
          {
            ...assignment,
            autoOpenAttempted:
              previous[String(assignment.tabId)]?.autoOpenAttempted,
          },
        ]),
    )
    const nextGlow: ConversationGlowTabs = {}
    for (const working of assignments.workingTabs ?? []) {
      if (this.closedTabs.has(working.tabId)) continue
      nextGlow[String(working.tabId)] = {
        conversationId: working.conversationId,
        runId: working.runId,
      }
    }
    const previousGlow = this.glow
    const unlit = Object.entries(previousGlow)
      .filter(([tabId, lit]) => !sameRun(lit, nextGlow[tabId]))
      .map(([tabId, lit]) => ({ tabId: Number(tabId), ...lit }))
    const lit = Object.entries(nextGlow)
      .filter(([tabId, working]) => !sameRun(working, previousGlow[tabId]))
      .map(([tabId, working]) => ({ tabId: Number(tabId), ...working }))

    const toOpen = Object.values(next).filter(
      (assignment) =>
        assignment.status === 'running' &&
        assignment.autoOpenId &&
        assignment.autoOpenId !== assignment.autoOpenAttempted,
    )
    // Persist consumption BEFORE the native call. Replaying after an ambiguous
    // failure or worker restart could override a user's close. Heartbeats repair
    // routing only; a new turn keeps the same creation id and cannot reopen it.
    for (const assignment of toOpen)
      assignment.autoOpenAttempted = assignment.autoOpenId

    // Storage is the handoff to independently mounted React panels. Commit it
    // before opening anything, but do not advance memory if the write fails:
    // the next heartbeat must still see the old state and retry the full handoff.
    await this.deps.writeViews(next)
    this.views = next
    // Same rule for glow: record it before the messages go out, so a worker
    // restart mid-way still knows which tabs to switch off later.
    await this.deps.writeGlow?.(nextGlow)
    this.glow = nextGlow
    const running = assignments.runningConversations ?? []
    const runningKey = JSON.stringify(running)
    if (this.deps.writeRunning && runningKey !== this.writtenRunning) {
      await this.deps.writeRunning(running)
      this.writtenRunning = runningKey
    }
    this.running = running
    const deleted = assignments.deletedConversations ?? []
    const deletedKey = JSON.stringify(deleted)
    if (this.deps.writeDeleted && deletedKey !== this.writtenDeleted) {
      await this.deps.writeDeleted(deleted)
      this.writtenDeleted = deletedKey
    }

    for (const stopped of unlit) {
      this.recentlyUnlit.delete(stopped.tabId)
      this.recentlyUnlit.set(stopped.tabId, stopped.conversationId)
    }
    for (const working of lit) this.recentlyUnlit.delete(working.tabId)
    for (const tabId of this.recentlyUnlit.keys()) {
      if (this.recentlyUnlit.size <= MAX_RECENTLY_UNLIT) break
      this.recentlyUnlit.delete(tabId)
    }

    await Promise.all(toOpen.map((assignment) => this.open(assignment)))
    await this.deactivate(unlit, next)
    for (const working of lit) await this.activate(working)
  }

  /**
   * The conversation whose run works in `tabId`, for the glow content script
   * to ask when its page starts. The push in `applyAssignments` reaches only
   * a page that is already there: a tab the agent opens is working before
   * its first page commits, and a page that keeps loading (PDF viewers, SSO
   * and streaming frames) never reaches the `complete` that `refreshGlow`
   * waits for, so without this pull such a tab never glows or gets its dot.
   */
  async workingConversation(tabId: number): Promise<string | undefined> {
    await this.reconciliation.catch(() => undefined)
    await this.ensureLoaded().catch(() => undefined)
    return this.glow[String(tabId)]?.conversationId
  }

  /**
   * Re-sends the glow state to a tab that just finished loading: on for a
   * tab still worked in, and off again for one recently switched off, whose
   * page may have missed that message while it was loading.
   */
  async refreshGlow(tabId: number): Promise<void> {
    await this.reconciliation.catch(() => undefined)
    await this.ensureLoaded().catch(() => undefined)
    const lit = this.glow[String(tabId)]
    const unlit = lit ? undefined : this.recentlyUnlit.get(tabId)
    if (!lit && !unlit) return
    try {
      await this.deps.sendGlow(tabId, {
        conversationId: lit?.conversationId ?? unlit ?? '',
        isActive: Boolean(lit),
      })
    } catch (error) {
      this.reportError(error, { phase: 'glow', tabId })
    }
  }

  private async deactivate(
    stopped: GlowingTab[],
    next: ConversationPanelViews,
  ): Promise<void> {
    // A run's outcome comes from the routing table: any panel still showing
    // that exact run says whether it completed (for the first-run confetti).
    const completedRuns = new Set(
      Object.values(next)
        .filter((assignment) => assignment.status === 'completed')
        .map((assignment) => runKey(assignment)),
    )
    const completed = stopped.filter((glow) => completedRuns.has(runKey(glow)))
    let showCompletion = false
    if (completed.length > 0) {
      try {
        showCompletion = !(await this.deps.hasShownConfetti())
      } catch (error) {
        this.reportError(error, { phase: 'completion-effect' })
      }
    }
    const confettiTabId = completed[0]?.tabId

    for (const assignment of stopped) {
      try {
        await this.deps.sendGlow(assignment.tabId, {
          conversationId: assignment.conversationId,
          isActive: false,
          ...(showCompletion && {
            showConfetti: assignment.tabId === confettiTabId,
          }),
        })
      } catch (error) {
        this.reportError(error, {
          phase: 'completion-effect',
          tabId: assignment.tabId,
        })
      }
    }
    if (showCompletion) {
      try {
        await this.deps.markConfettiShown()
      } catch (error) {
        this.reportError(error, { phase: 'completion-effect' })
      }
    }
  }

  private async runReconnectLoop(): Promise<void> {
    let retryDelayMs = 250
    while (!this.stopped) {
      this.connectAbort = new AbortController()
      try {
        await this.consumeAssignments(this.connectAbort.signal)
        retryDelayMs = 250
      } catch (error) {
        if (this.stopped || this.connectAbort.signal.aborted) break
        this.reportError(error, { phase: 'stream' })
      }
      if (this.stopped) break
      await (this.deps.wait ?? waitFor)(
        retryDelayMs,
        this.connectAbort.signal,
      ).catch(() => undefined)
      retryDelayMs = Math.min(retryDelayMs * 2, 5_000)
    }
  }

  private async consumeAssignments(signal: AbortSignal): Promise<void> {
    const serverUrl = await this.deps.resolveServerUrl()
    const connection = new AbortController()
    const forward = () => connection.abort(signal.reason)
    if (signal.aborted) forward()
    signal.addEventListener('abort', forward, { once: true })
    const guard = stallGuard(
      connection,
      this.deps.streamStallMs ?? DEFAULT_STREAM_STALL_MS,
    )
    try {
      const query = await this.identityQuery()
      const response = await this.deps.fetch(
        `${serverUrl}/chat/panels${query}`,
        {
          headers: { Accept: 'text/event-stream' },
          signal: connection.signal,
        },
      )
      if (!response.ok || !response.body) {
        throw new Error(`Conversation panels unavailable (${response.status})`)
      }

      // The parser buffers arbitrary fetch chunk boundaries. Each full
      // assignment set is reconciled in stream order, including periodic
      // healing heartbeats.
      const events = response.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(watchActivity<string>(() => guard.touch()))
        .pipeThrough(new EventSourceParserStream())
      let scheduleRevision: number | undefined
      let isFirst = true
      for await (const message of events) {
        let decoded: unknown
        try {
          decoded = JSON.parse(message.data)
        } catch {
          continue
        }
        const assignments =
          ConversationPanelAssignmentsSchema.safeParse(decoded)
        if (!assignments.success) continue
        const revision = assignments.data.scheduleRevision
        if (isFirst || revision !== scheduleRevision) {
          isFirst = false
          scheduleRevision = revision
          await this.deps
            .onScheduleChange?.()
            .catch((error) => this.reportError(error, { phase: 'stream' }))
        }
        await this.reconcile(assignments.data)
      }
    } finally {
      guard.stop()
      signal.removeEventListener('abort', forward)
    }
  }

  /** Empty when the worker cannot identify itself; panels work without it. */
  private async identityQuery(): Promise<string> {
    try {
      const worker = await this.deps.identify?.()
      if (!worker) return ''
      return `?${new URLSearchParams({
        profileId: worker.profileId,
        workerId: worker.workerId,
        ownSetup: String(worker.ownSetup),
      })}`
    } catch (error) {
      this.reportError(error, { phase: 'stream' })
      return ''
    }
  }

  private async open(assignment: ConversationPanelAssignment): Promise<void> {
    try {
      const browserTab = await this.deps.getTab(assignment.tabId)
      await this.deps.openPanel({
        tabId: assignment.tabId,
        windowId: browserTab.windowId,
      })
    } catch (error) {
      // The tab may have closed or native registration may have failed. Never
      // convert an uncertain result into a recurring instruction to reopen.
      this.reportError(error, {
        phase: 'open-panel',
        tabId: assignment.tabId,
      })
    }
  }

  private async activate(working: GlowingTab): Promise<void> {
    try {
      await this.deps.sendGlow(working.tabId, {
        conversationId: working.conversationId,
        isActive: true,
      })
    } catch (error) {
      this.reportError(error, { phase: 'glow', tabId: working.tabId })
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      const loading = Promise.all([
        this.deps.readViews(),
        this.deps.readGlow?.() ?? Promise.resolve(this.glow),
      ]).then(([views, glow]) => {
        // Session storage carries the last assignment set across MV3 worker
        // suspension, allowing reconciliation to stop glows from a finished run.
        this.views = views
        this.glow = glow
      })
      this.loadPromise = loading
      try {
        await loading
      } catch (error) {
        // Storage can be briefly unavailable during extension startup. A failed
        // read must not poison every later SSE reconnect with the same promise.
        if (this.loadPromise === loading) this.loadPromise = undefined
        throw error
      }
      return
    }
    await this.loadPromise
  }

  private reportError(
    error: unknown,
    context: ConversationPanelBrokerErrorContext,
  ): void {
    try {
      this.deps.reportError?.(error, context)
    } catch {
      // Diagnostics must never become another failure in the reconciliation path.
    }
  }
}

interface GlowingTab {
  tabId: number
  conversationId: string
  runId: string
}

function sameRun(
  left: { conversationId: string; runId: string } | undefined,
  right: { conversationId: string; runId: string } | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.conversationId === right.conversationId &&
    left.runId === right.runId
  )
}

function runKey(run: { conversationId: string; runId: string }): string {
  return `${run.conversationId}\0${run.runId}`
}

function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timeout = setTimeout(resolve, milliseconds)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}
