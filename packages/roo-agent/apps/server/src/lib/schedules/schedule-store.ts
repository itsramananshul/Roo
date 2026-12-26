/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { and, eq, isNull } from 'drizzle-orm'
import {
  actionCacheRecorder,
  scheduleScope,
} from '../action-cache/action-cache-recorder'
import { getDb } from '../db'
import {
  type DayRun,
  type NewScheduledJobRow,
  type ScheduledJobRow,
  scheduledJobs,
} from '../db/schema'
import { dbProviderStore } from '../providers/provider-store'

/**
 * The store stamps `updatedAt` and defaults `createdAt`, so callers supply
 * neither. `createdAt` stays optional so an import can preserve the original
 * creation time when it has one. `deletedProviderName` is the store's own too:
 * a write that names a provider (or none, with null) clears it.
 */
export type ScheduledJobUpsert = Omit<
  NewScheduledJobRow,
  'updatedAt' | 'createdAt' | 'daysRun' | 'deletedProviderName'
> & {
  createdAt?: number
}

/** The provider a job was to be saved with is not there (any more). */
export class DeletedProviderError extends Error {
  constructor() {
    super(
      'The agent or model chosen for this task was deleted. Choose another one.',
    )
    this.name = 'DeletedProviderError'
  }
}

export interface ScheduledJobStore {
  list(): Promise<ScheduledJobRow[]>
  get(id: string): Promise<ScheduledJobRow | null>
  /** Insert or replace by id. This is the app's ordinary write path. */
  upsert(row: ScheduledJobUpsert): Promise<ScheduledJobRow>
  remove(id: string): Promise<boolean>
  /**
   * Gives a job without a home profile one. Not an edit, so `updatedAt` stays:
   * the catch-up at browser start reads it as the time the job was set up.
   */
  adopt(id: string, profileId: string): Promise<void>
  /**
   * An occurrence was left out on purpose. Moves `updatedAt`, so the catch-up
   * at browser start does not take that occurrence for a missed one.
   */
  recordSkip(id: string, at: number): Promise<void>
  /** Replaces the days a daily job ran on. Not an edit either. */
  setDaysRun(id: string, daysRun: DayRun[]): Promise<void>
}

async function list(): Promise<ScheduledJobRow[]> {
  return getDb().select().from(scheduledJobs).all()
}

async function get(id: string): Promise<ScheduledJobRow | null> {
  const [row] = await getDb()
    .select()
    .from(scheduledJobs)
    .where(eq(scheduledJobs.id, id))
    .limit(1)
  return row ?? null
}

/**
 * Drops the browser steps recorded for a task's text once no task has it.
 * They hold what was typed, and nothing would ever replay or show them again.
 */
async function forgetRecordedSteps(query: string): Promise<void> {
  const { scope } = scheduleScope(query)
  const jobs = await list()
  if (jobs.some((job) => scheduleScope(job.query).scope === scope)) return
  await actionCacheRecorder.deleteScope(scope)
}

async function upsert(row: ScheduledJobUpsert): Promise<ScheduledJobRow> {
  const now = Date.now()
  const previous = await get(row.id)
  if (row.providerId && !(await dbProviderStore.get(row.providerId))) {
    throw new DeletedProviderError()
  }
  // At its new time the job may run today, even if it already did.
  const timeChanged =
    previous?.scheduleType !== row.scheduleType ||
    previous.scheduleTime !== (row.scheduleTime ?? null)
  const [saved] = await getDb()
    .insert(scheduledJobs)
    .values({ ...row, createdAt: row.createdAt ?? now, updatedAt: now })
    .onConflictDoUpdate({
      target: scheduledJobs.id,
      set: {
        ...row,
        createdAt: undefined,
        updatedAt: now,
        ...(timeChanged && { daysRun: null }),
        ...(row.providerId !== undefined && { deletedProviderName: null }),
      },
    })
    .returning()
  if (previous && previous.query !== saved.query) {
    await forgetRecordedSteps(previous.query)
  }
  return saved
}

async function remove(id: string): Promise<boolean> {
  const deleted = await getDb()
    .delete(scheduledJobs)
    .where(eq(scheduledJobs.id, id))
    .returning({ id: scheduledJobs.id, query: scheduledJobs.query })
  for (const job of deleted) await forgetRecordedSteps(job.query)
  return deleted.length > 0
}

async function adopt(id: string, profileId: string): Promise<void> {
  await getDb()
    .update(scheduledJobs)
    .set({ homeProfileId: profileId })
    .where(and(eq(scheduledJobs.id, id), isNull(scheduledJobs.homeProfileId)))
}

async function recordSkip(id: string, at: number): Promise<void> {
  await getDb()
    .update(scheduledJobs)
    .set({ updatedAt: at })
    .where(eq(scheduledJobs.id, id))
}

async function setDaysRun(id: string, daysRun: DayRun[]): Promise<void> {
  await getDb()
    .update(scheduledJobs)
    .set({ daysRun })
    .where(eq(scheduledJobs.id, id))
}

export const dbScheduledJobStore: ScheduledJobStore = {
  list,
  get,
  upsert,
  remove,
  adopt,
  recordSkip,
  setDaysRun,
}
