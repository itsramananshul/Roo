/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Durable record of each conversation's latest agent run, so a run that was
 * still going when the server stopped can be resumed on the next start
 * (api/services/run-recovery.ts). One row per conversation, kept only while
 * its run is going: a run that settles or is abandoned deletes its row.
 */

import type { ChatAccessMode } from '@roo/shared/schemas/agent'
import {
  type BrowserContext,
  BrowserContextSchema,
} from '@roo/shared/schemas/browser-context'
import { and, eq, ne } from 'drizzle-orm'
import { getDb, type RooDatabase } from '../db'
import { conversationRunStates } from '../db/schema'

export type RunMode = 'native' | 'acp'
/**
 * Rows exist only while a run is `running`: a settled or abandoned run's row
 * is deleted. The other values are only found in rows written before that.
 */
export type RunStateStatus =
  | 'running'
  | 'completed'
  | 'aborted'
  | 'failed'
  | 'abandoned'

/** A tab the run owned, as it was at the run's last checkpoint. */
export interface RunTab {
  /** Chrome tab id; when it is trusted again, see matchSavedTab. */
  id: number
  url: string
  /** The user had it for a step only they can do, such as signing in. */
  signIn?: true
  /** What the run's claim on it rested on (tab-ownership.ts, TabClaim). */
  handedOver?: true
  fullAccess?: true
}

/** Something the user sent while a run was going. */
export interface RunMessage {
  /** The id it has, or will have, in the chat. */
  id: string
  text: string
  /** All before it was answered: the run works on this one now. */
  isNext?: boolean
}

/** What a run did so far that a resume needs to know. */
export interface RunProgress {
  /** The conversation was saved at least once during this run. */
  saved: boolean
  /** Tabs the run owned at its last checkpoint. */
  tabs: RunTab[]
  /**
   * Tabs whose side panel showed this conversation, so a resumed run is
   * routed back to them (routing only; no panel is opened).
   */
  panelTabs?: RunTab[]
  /** The start of the browser the tab ids are from (CdpConnection.browserId). */
  browserId?: string
  /**
   * Steps saved since the run last started or resumed. A resumed run that
   * gets work done is no crash loop, so its resume budget starts over.
   */
  stepsSinceResume?: number
  /** When the last step was saved (ms since epoch). */
  lastStepAt?: number
  /**
   * A step was saved since the run first started, across all its resumes,
   * so the user's request (or a resume note carrying it) is in the saved
   * history. Unlike `saved`, an existing conversation does not set it.
   * Rows from before it was recorded fall back to `saved`.
   */
  requestSaved?: boolean
  /**
   * What the user added since the run first started, handed to the agent or
   * still queued. The chat may not hold it yet, so a restart reads it here.
   */
  messages?: RunMessage[]
  /** The tab the last of them came from, when it has one. */
  sentFrom?: BrowserContext
}

export const EMPTY_RUN_PROGRESS: RunProgress = { saved: false, tabs: [] }

/**
 * Rows written before progress was recorded (or damaged ones) cannot say
 * whether their conversation was ever saved. They count as saved, so a conversation that is
 * gone is treated as deleted and never recreated by a resume.
 */
const LEGACY_RUN_PROGRESS: RunProgress = { saved: true, tabs: [] }

/**
 * Key of the progress inside `request_json`. Kept apart from the request
 * itself: `request` on a record never contains it.
 */
const PROGRESS_KEY = 'runProgress'

export interface RunStateRecord {
  conversationId: string
  runId: string
  mode: RunMode
  status: RunStateStatus
  /** What the user asked for when the run started. */
  userRequest: string
  /** The sanitized chat request (see sanitizeRunRequest). */
  request: Record<string, unknown>
  progress: RunProgress
  resumeCount: number
  abandonedReason?: string
  startedAt: number
  updatedAt: number
}

export interface BeginRunInput {
  conversationId: string
  runId: string
  mode: RunMode
  userRequest: string
  request: Record<string, unknown>
  /** Carried over by a resumed run; a new run starts with none. */
  progress?: RunProgress
  resumeCount: number
  startedAt: number
}

export interface RunStateStore {
  /** Records a run as running, replacing the conversation's previous run. */
  begin(input: BeginRunInput): Promise<void>
  /** Records a run's progress, but only while it is still the latest. */
  updateProgress(
    conversationId: string,
    runId: string,
    progress: RunProgress,
  ): Promise<void>
  /**
   * The access mode a resume of the conversation's run continues in. False
   * when it has no run to resume.
   */
  setAccessMode(
    conversationId: string,
    accessMode: ChatAccessMode,
  ): Promise<boolean>
  /**
   * Removes a run's record once it settled (completed, stopped, failed) or was
   * abandoned, but only while it is still the conversation's latest run.
   */
  finish(conversationId: string, runId: string): Promise<void>
  /** Runs that were still going when the process last stopped. */
  listRunning(): Promise<RunStateRecord[]>
  /** Removes rows of settled runs left by earlier versions. */
  deleteSettled(): Promise<void>
  get(conversationId: string): Promise<RunStateRecord | undefined>
  delete(conversationId: string): Promise<void>
}

/**
 * SQLite-backed store. Every write is synchronous, so writes land in the
 * order they are issued (a finish before the next begin).
 */
export class DbRunStateStore implements RunStateStore {
  constructor(private readonly database?: RooDatabase) {}

  private get db(): RooDatabase {
    return this.database ?? getDb()
  }

  async begin(input: BeginRunInput): Promise<void> {
    const now = Date.now()
    const row = {
      conversationId: input.conversationId,
      runId: input.runId,
      mode: input.mode,
      status: 'running' as const,
      userRequest: input.userRequest,
      requestJson: JSON.stringify(
        withProgress(input.request, input.progress ?? EMPTY_RUN_PROGRESS),
      ),
      resumeCount: input.resumeCount,
      abandonedReason: null,
      startedAt: input.startedAt,
      updatedAt: now,
    }
    this.db
      .insert(conversationRunStates)
      .values(row)
      .onConflictDoUpdate({
        target: conversationRunStates.conversationId,
        set: row,
      })
      .run()
  }

  async updateProgress(
    conversationId: string,
    runId: string,
    progress: RunProgress,
  ): Promise<void> {
    const where = and(
      eq(conversationRunStates.conversationId, conversationId),
      eq(conversationRunStates.runId, runId),
    )
    // Read and write are both synchronous, so nothing lands in between.
    const row = this.db
      .select({ requestJson: conversationRunStates.requestJson })
      .from(conversationRunStates)
      .where(where)
      .get()
    if (!row) return
    const { request } = parseRequestJson(row.requestJson)
    // As in setAccessMode; writing would replace what is left of the request.
    if (Object.keys(request).length === 0) return
    this.db
      .update(conversationRunStates)
      .set({
        requestJson: JSON.stringify(withProgress(request, progress)),
        updatedAt: Date.now(),
      })
      .where(where)
      .run()
  }

  async setAccessMode(
    conversationId: string,
    accessMode: ChatAccessMode,
  ): Promise<boolean> {
    const where = eq(conversationRunStates.conversationId, conversationId)
    const row = this.db
      .select({ requestJson: conversationRunStates.requestJson })
      .from(conversationRunStates)
      .where(where)
      .get()
    if (!row) return false
    const { request, progress } = parseRequestJson(row.requestJson)
    // A damaged record cannot be resumed; leave it for recovery to abandon.
    if (Object.keys(request).length === 0) return false
    this.db
      .update(conversationRunStates)
      .set({
        requestJson: JSON.stringify(
          withProgress({ ...request, accessMode }, progress),
        ),
      })
      .where(where)
      .run()
    return true
  }

  async finish(conversationId: string, runId: string): Promise<void> {
    this.db
      .delete(conversationRunStates)
      .where(
        and(
          eq(conversationRunStates.conversationId, conversationId),
          eq(conversationRunStates.runId, runId),
        ),
      )
      .run()
  }

  async listRunning(): Promise<RunStateRecord[]> {
    return this.db
      .select()
      .from(conversationRunStates)
      .where(eq(conversationRunStates.status, 'running'))
      .all()
      .map(toRecord)
  }

  async deleteSettled(): Promise<void> {
    this.db
      .delete(conversationRunStates)
      .where(ne(conversationRunStates.status, 'running'))
      .run()
  }

  async get(conversationId: string): Promise<RunStateRecord | undefined> {
    const row = this.db
      .select()
      .from(conversationRunStates)
      .where(eq(conversationRunStates.conversationId, conversationId))
      .get()
    return row ? toRecord(row) : undefined
  }

  async delete(conversationId: string): Promise<void> {
    this.db
      .delete(conversationRunStates)
      .where(eq(conversationRunStates.conversationId, conversationId))
      .run()
  }
}

function withProgress(
  request: Record<string, unknown>,
  progress: RunProgress,
): Record<string, unknown> {
  return { ...request, [PROGRESS_KEY]: progress }
}

function parseRequestJson(json: string): {
  request: Record<string, unknown>
  progress: RunProgress
} {
  try {
    const parsed: unknown = JSON.parse(json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { [PROGRESS_KEY]: progress, ...request } = parsed as Record<
        string,
        unknown
      >
      return {
        request,
        progress:
          PROGRESS_KEY in parsed ? toProgress(progress) : LEGACY_RUN_PROGRESS,
      }
    }
  } catch {
    // A damaged row cannot be resumed; recovery abandons it.
  }
  return { request: {}, progress: LEGACY_RUN_PROGRESS }
}

function toRunTabs(value: unknown): RunTab[] {
  return Array.isArray(value)
    ? value.filter(
        (tab): tab is RunTab =>
          typeof tab === 'object' &&
          tab !== null &&
          Number.isInteger((tab as RunTab).id) &&
          typeof (tab as RunTab).url === 'string',
      )
    : []
}

function toRunMessages(value: unknown): RunMessage[] {
  return Array.isArray(value)
    ? value.filter(
        (message): message is RunMessage =>
          typeof message?.id === 'string' && typeof message.text === 'string',
      )
    : []
}

function toProgress(value: unknown): RunProgress {
  if (!value || typeof value !== 'object') return EMPTY_RUN_PROGRESS
  const {
    saved,
    tabs,
    panelTabs,
    browserId,
    stepsSinceResume,
    lastStepAt,
    requestSaved,
    messages,
    sentFrom,
  } = value as {
    saved?: unknown
    tabs?: unknown
    panelTabs?: unknown
    browserId?: unknown
    stepsSinceResume?: unknown
    lastStepAt?: unknown
    requestSaved?: unknown
    messages?: unknown
    sentFrom?: unknown
  }
  const panels = toRunTabs(panelTabs)
  const added = toRunMessages(messages)
  const from = BrowserContextSchema.safeParse(sentFrom)
  // Every field written is read back: the step count and time are what keep
  // a long task resuming across restarts (see planRunRecovery).
  return {
    saved: saved === true,
    tabs: toRunTabs(tabs),
    ...(panels.length > 0 && { panelTabs: panels }),
    ...(typeof browserId === 'string' && { browserId }),
    ...(Number.isInteger(stepsSinceResume) &&
      (stepsSinceResume as number) >= 0 && {
        stepsSinceResume: stepsSinceResume as number,
      }),
    ...(Number.isFinite(lastStepAt) && { lastStepAt: lastStepAt as number }),
    ...(typeof requestSaved === 'boolean' && { requestSaved }),
    ...(added.length > 0 && { messages: added }),
    ...(from.success && { sentFrom: from.data }),
  }
}

function toRecord(
  row: typeof conversationRunStates.$inferSelect,
): RunStateRecord {
  const { request, progress } = parseRequestJson(row.requestJson)
  return {
    conversationId: row.conversationId,
    runId: row.runId,
    mode: row.mode,
    status: row.status,
    userRequest: row.userRequest,
    request,
    progress,
    resumeCount: row.resumeCount,
    abandonedReason: row.abandonedReason ?? undefined,
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
  }
}
