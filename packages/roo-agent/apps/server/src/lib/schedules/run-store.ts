/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { and, desc, eq, inArray, lt, ne } from 'drizzle-orm'
import { getDb } from '../db'
import {
  type NewScheduledJobRunRow,
  type ScheduledJobRunRow,
  scheduledJobRuns,
} from '../db/schema'

/**
 * The store stamps `updatedAt` and defaults `createdAt`, so callers supply
 * neither. `createdAt` stays optional so an import can preserve the original
 * creation time when it has one.
 */
export type ScheduledJobRunUpsert = Omit<
  NewScheduledJobRunRow,
  'updatedAt' | 'createdAt'
> & {
  createdAt?: number
}

/**
 * Runs kept per job. The extension applied this cap when it owned the history,
 * trimming as it created each run; keeping the number here means it holds
 * however the run was written rather than only on the path that happened to
 * enforce it.
 */
export const MAX_RUNS_PER_JOB = 15

/** The run's job was deleted, and its history with it. */
export class UnknownJobError extends Error {
  constructor() {
    super('Unknown scheduled job')
  }
}

/** A run refers to nothing but its job. */
function isMissingJob(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    ('code' in error && error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') ||
    isMissingJob(error.cause)
  )
}

export interface ScheduledJobRunStore {
  list(): Promise<ScheduledJobRunRow[]>
  get(id: string): Promise<ScheduledJobRunRow | null>
  /** Insert or replace by id. A run is written once when it starts and again
   * when it finishes, so this is the ordinary write path. Throws an
   * UnknownJobError when the job is gone. */
  upsert(row: ScheduledJobRunUpsert): Promise<ScheduledJobRunRow>
  remove(id: string): Promise<boolean>
  /** Drops all but the newest `keep` runs of a job. Returns how many went. */
  prune(jobId: string, keep?: number): Promise<number>
  /**
   * The job's newest completed run that started before `startedAt`, other
   * than `excludeId`. The baseline a finished run is diffed against.
   */
  previousCompleted(
    jobId: string,
    startedAt: number,
    excludeId: string,
  ): Promise<ScheduledJobRunRow | null>
}

async function list(): Promise<ScheduledJobRunRow[]> {
  return getDb()
    .select()
    .from(scheduledJobRuns)
    .orderBy(desc(scheduledJobRuns.startedAt))
    .all()
}

async function get(id: string): Promise<ScheduledJobRunRow | null> {
  const [row] = await getDb()
    .select()
    .from(scheduledJobRuns)
    .where(eq(scheduledJobRuns.id, id))
    .limit(1)
  return row ?? null
}

async function upsert(row: ScheduledJobRunUpsert): Promise<ScheduledJobRunRow> {
  const now = Date.now()
  const [saved] = await getDb()
    .insert(scheduledJobRuns)
    .values({ ...row, createdAt: row.createdAt ?? now, updatedAt: now })
    .onConflictDoUpdate({
      target: scheduledJobRuns.id,
      set: {
        ...row,
        createdAt: undefined,
        // One may have been added since the caller read the row.
        notices: undefined,
        updatedAt: now,
      },
    })
    .returning()
    .catch((error) => {
      throw isMissingJob(error) ? new UnknownJobError() : error
    })
  return saved
}

async function prune(
  jobId: string,
  keep: number = MAX_RUNS_PER_JOB,
): Promise<number> {
  const rows = await getDb()
    .select({
      id: scheduledJobRuns.id,
      startedAt: scheduledJobRuns.startedAt,
    })
    .from(scheduledJobRuns)
    .where(eq(scheduledJobRuns.jobId, jobId))
    .orderBy(desc(scheduledJobRuns.startedAt))
    .all()

  // A clock that was ahead left runs stamped in the future. Drop those first so
  // they cannot push out runs written once the clock is right again.
  const now = Date.now()
  const current = rows.filter((row) => row.startedAt <= now)
  const future = rows.filter((row) => row.startedAt > now)
  const kept = new Set(
    [...current, ...future].slice(0, keep).map((row) => row.id),
  )
  const stale = rows.filter((row) => !kept.has(row.id)).map((row) => row.id)
  if (stale.length === 0) return 0

  await getDb()
    .delete(scheduledJobRuns)
    .where(inArray(scheduledJobRuns.id, stale))
  return stale.length
}

async function remove(id: string): Promise<boolean> {
  const deleted = await getDb()
    .delete(scheduledJobRuns)
    .where(eq(scheduledJobRuns.id, id))
    .returning({ id: scheduledJobRuns.id })
  return deleted.length > 0
}

async function previousCompleted(
  jobId: string,
  startedAt: number,
  excludeId: string,
): Promise<ScheduledJobRunRow | null> {
  const [row] = await getDb()
    .select()
    .from(scheduledJobRuns)
    .where(
      and(
        eq(scheduledJobRuns.jobId, jobId),
        eq(scheduledJobRuns.status, 'completed'),
        lt(scheduledJobRuns.startedAt, startedAt),
        ne(scheduledJobRuns.id, excludeId),
      ),
    )
    .orderBy(desc(scheduledJobRuns.startedAt))
    .limit(1)
  return row ?? null
}

export const dbScheduledJobRunStore: ScheduledJobRunStore = {
  list,
  get,
  upsert,
  remove,
  prune,
  previousCompleted,
}
