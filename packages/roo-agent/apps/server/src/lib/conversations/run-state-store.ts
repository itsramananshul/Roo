/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Durable record of each conversation's latest agent run, so a run that was
 * still going when the server stopped can be resumed on the next start
 * (api/services/run-recovery.ts). One row per conversation.
 */

import { and, eq } from 'drizzle-orm'
import { getDb, type RooDatabase } from '../db'
import { conversationRunStates } from '../db/schema'

export type RunMode = 'native' | 'acp'
export type RunStateStatus =
  | 'running'
  | 'completed'
  | 'aborted'
  | 'failed'
  | 'abandoned'

export interface RunStateRecord {
  conversationId: string
  runId: string
  mode: RunMode
  status: RunStateStatus
  /** What the user asked for when the run started. */
  userRequest: string
  /** The sanitized chat request (see sanitizeRunRequest). */
  request: Record<string, unknown>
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
  resumeCount: number
  startedAt: number
}

export interface RunStateStore {
  /** Records a run as running, replacing the conversation's previous run. */
  begin(input: BeginRunInput): Promise<void>
  /** Settles a run, but only while it is still the conversation's latest. */
  settle(
    conversationId: string,
    runId: string,
    status: Exclude<RunStateStatus, 'running' | 'abandoned'>,
  ): Promise<void>
  /** Marks an interrupted run as not resumed, with the reason. */
  abandon(conversationId: string, runId: string, reason: string): Promise<void>
  /** Runs that were still going when the process last stopped. */
  listRunning(): Promise<RunStateRecord[]>
  get(conversationId: string): Promise<RunStateRecord | undefined>
  delete(conversationId: string): Promise<void>
}

/**
 * SQLite-backed store. Every write is a single synchronous statement, so
 * writes land in the order they are issued (a settle before the next begin).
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
      requestJson: JSON.stringify(input.request),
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

  async settle(
    conversationId: string,
    runId: string,
    status: Exclude<RunStateStatus, 'running' | 'abandoned'>,
  ): Promise<void> {
    this.db
      .update(conversationRunStates)
      .set({ status, updatedAt: Date.now() })
      .where(
        and(
          eq(conversationRunStates.conversationId, conversationId),
          eq(conversationRunStates.runId, runId),
        ),
      )
      .run()
  }

  async abandon(
    conversationId: string,
    runId: string,
    reason: string,
  ): Promise<void> {
    this.db
      .update(conversationRunStates)
      .set({
        status: 'abandoned',
        abandonedReason: reason,
        updatedAt: Date.now(),
      })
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

function toRecord(
  row: typeof conversationRunStates.$inferSelect,
): RunStateRecord {
  let request: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(row.requestJson)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      request = parsed as Record<string, unknown>
    }
  } catch {
    // A damaged row cannot be resumed; recovery abandons it.
  }
  return {
    conversationId: row.conversationId,
    runId: row.runId,
    mode: row.mode,
    status: row.status,
    userRequest: row.userRequest,
    request,
    resumeCount: row.resumeCount,
    abandonedReason: row.abandonedReason ?? undefined,
    startedAt: row.startedAt,
    updatedAt: row.updatedAt,
  }
}
