/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Persistence for page watches and their check history.
 *
 * The runner (watch-runner.ts), the /watches routes and the `watch_page` agent
 * tool all write through this store, so the bounds live here rather than in
 * any one caller: stored page text is capped at MAX_CONTENT_CHARS, and only the
 * newest MAX_CHECKS_PER_WATCH check rows survive each write.
 *
 * Only meaningful checks become rows: the first (baseline) check, every check
 * whose content changed, and a failure whose error differs from the previous
 * one. An unchanged check only advances `lastCheckedAt`, so a watch polled
 * every minute keeps its change history instead of filling it with no-ops.
 */

import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm'
import { getDb } from '../db'
import {
  type PageWatchCheckRow,
  type PageWatchRow,
  pageWatchChecks,
  pageWatches,
} from '../db/schema'
import { capText, MAX_CONTENT_CHARS } from './text-diff'

export const MAX_CHECKS_PER_WATCH = 50
/**
 * The order checks were added in, which `checkedAt` is not: after the computer
 * clock is set back, new checks carry earlier times than old ones.
 */
const CHECK_ROW = sql<number>`${pageWatchChecks}.rowid`
const NEWEST_CHECK_FIRST = desc(CHECK_ROW)
/** Changes returned per /watches/changes poll. */
export const MAX_CHANGES_PER_POLL = 50

export interface PageWatchInput {
  name: string
  url: string
  selector?: string | null
  intervalMinutes?: number
  enabled?: boolean
  notify?: boolean
}

export type PageWatchPatch = Partial<PageWatchInput>

/** What a check found. `checkedAt` is when the check finished. */
export type PageWatchCheckOutcome =
  | {
      ok: true
      checkedAt: number
      content: string
      contentHash: string
      /** True only when a previous snapshot existed and differs. */
      changed: boolean
      diff: string | null
    }
  | { ok: false; checkedAt: number; error: string }

/** A changed check joined with its watch, for the extension's notifier. */
export interface PageWatchChange {
  checkId: string
  watchId: string
  name: string
  url: string
  notify: boolean
  checkedAt: number
  diff: string | null
}

export interface PageWatchStore {
  list(): Promise<PageWatchRow[]>
  get(id: string): Promise<PageWatchRow | null>
  create(input: PageWatchInput): Promise<PageWatchRow>
  update(id: string, patch: PageWatchPatch): Promise<PageWatchRow | null>
  remove(id: string): Promise<boolean>
  /** Applies a check to the watch and, when it is worth keeping, adds a row. */
  recordCheck(
    watchId: string,
    outcome: PageWatchCheckOutcome,
  ): Promise<PageWatchCheckRow | null>
  /** Newest first. */
  listChecks(watchId: string, limit?: number): Promise<PageWatchCheckRow[]>
  /**
   * Changed checks after `since` (epoch ms), oldest first. With `after` (from
   * lastCheckRow) also those added after that row, whatever their time. Not
   * `after` alone: deleting the newest checks frees their row numbers.
   */
  listChangesSince(since: number, after?: number): Promise<PageWatchChange[]>
  /** Row number of the check added last; 0 without checks. */
  lastCheckRow(): Promise<number>
}

async function list(): Promise<PageWatchRow[]> {
  return getDb()
    .select()
    .from(pageWatches)
    .orderBy(desc(pageWatches.createdAt))
    .all()
}

async function get(id: string): Promise<PageWatchRow | null> {
  const [row] = await getDb()
    .select()
    .from(pageWatches)
    .where(eq(pageWatches.id, id))
    .limit(1)
  return row ?? null
}

async function create(input: PageWatchInput): Promise<PageWatchRow> {
  const now = Date.now()
  const [row] = await getDb()
    .insert(pageWatches)
    .values({
      id: crypto.randomUUID(),
      name: input.name,
      url: input.url,
      selector: input.selector ?? null,
      intervalMinutes: input.intervalMinutes,
      enabled: input.enabled,
      notify: input.notify,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  return row
}

async function update(
  id: string,
  patch: PageWatchPatch,
): Promise<PageWatchRow | null> {
  const existing = await get(id)
  if (!existing) return null
  // A different page or region makes the stored snapshot meaningless, so the
  // next check starts a fresh baseline rather than reporting the switch itself
  // as a change.
  const targetChanged =
    (patch.url !== undefined && patch.url !== existing.url) ||
    (patch.selector !== undefined &&
      (patch.selector ?? null) !== existing.selector)
  const [row] = await getDb()
    .update(pageWatches)
    .set({
      ...patch,
      ...(targetChanged && {
        lastContent: null,
        lastContentHash: null,
        lastError: null,
      }),
      updatedAt: Date.now(),
    })
    .where(eq(pageWatches.id, id))
    .returning()
  return row ?? null
}

async function remove(id: string): Promise<boolean> {
  const deleted = await getDb()
    .delete(pageWatches)
    .where(eq(pageWatches.id, id))
    .returning({ id: pageWatches.id })
  return deleted.length > 0
}

async function pruneChecks(watchId: string): Promise<void> {
  const rows = await getDb()
    .select({ id: pageWatchChecks.id })
    .from(pageWatchChecks)
    .where(eq(pageWatchChecks.watchId, watchId))
    .orderBy(NEWEST_CHECK_FIRST)
    .all()
  const stale = rows.slice(MAX_CHECKS_PER_WATCH).map((row) => row.id)
  if (stale.length === 0) return
  await getDb()
    .delete(pageWatchChecks)
    .where(inArray(pageWatchChecks.id, stale))
}

async function recordCheck(
  watchId: string,
  outcome: PageWatchCheckOutcome,
): Promise<PageWatchCheckRow | null> {
  const watch = await get(watchId)
  if (!watch) return null
  const db = getDb()

  if (!outcome.ok) {
    await db
      .update(pageWatches)
      .set({ lastCheckedAt: outcome.checkedAt, lastError: outcome.error })
      .where(eq(pageWatches.id, watchId))
    // A page that stays down is one event, not one row per poll.
    if (watch.lastError === outcome.error) return null
    const [row] = await db
      .insert(pageWatchChecks)
      .values({
        id: crypto.randomUUID(),
        watchId,
        checkedAt: outcome.checkedAt,
        changed: false,
        error: outcome.error,
      })
      .returning()
    await pruneChecks(watchId)
    return row
  }

  const isBaseline = watch.lastContentHash === null
  await db
    .update(pageWatches)
    .set({
      lastCheckedAt: outcome.checkedAt,
      lastError: null,
      lastContentHash: outcome.contentHash,
      lastContent: capText(outcome.content, MAX_CONTENT_CHARS),
      ...(outcome.changed && { lastChangedAt: outcome.checkedAt }),
    })
    .where(eq(pageWatches.id, watchId))

  if (!outcome.changed && !isBaseline) return null
  const [row] = await db
    .insert(pageWatchChecks)
    .values({
      id: crypto.randomUUID(),
      watchId,
      checkedAt: outcome.checkedAt,
      changed: outcome.changed,
      contentHash: outcome.contentHash,
      diff: outcome.diff,
    })
    .returning()
  await pruneChecks(watchId)
  return row
}

async function listChecks(
  watchId: string,
  limit: number = MAX_CHECKS_PER_WATCH,
): Promise<PageWatchCheckRow[]> {
  return getDb()
    .select()
    .from(pageWatchChecks)
    .where(eq(pageWatchChecks.watchId, watchId))
    .orderBy(NEWEST_CHECK_FIRST)
    .limit(limit)
    .all()
}

async function listChangesSince(
  since: number,
  after?: number,
): Promise<PageWatchChange[]> {
  return getDb()
    .select({
      checkId: pageWatchChecks.id,
      watchId: pageWatchChecks.watchId,
      name: pageWatches.name,
      url: pageWatches.url,
      notify: pageWatches.notify,
      checkedAt: pageWatchChecks.checkedAt,
      diff: pageWatchChecks.diff,
    })
    .from(pageWatchChecks)
    .innerJoin(pageWatches, eq(pageWatches.id, pageWatchChecks.watchId))
    .where(
      and(
        eq(pageWatchChecks.changed, true),
        or(
          gt(pageWatchChecks.checkedAt, since),
          after === undefined ? undefined : gt(CHECK_ROW, after),
        ),
      ),
    )
    .orderBy(asc(pageWatchChecks.checkedAt))
    .limit(MAX_CHANGES_PER_POLL)
    .all()
}

async function lastCheckRow(): Promise<number> {
  const [newest] = await getDb()
    .select({ row: CHECK_ROW })
    .from(pageWatchChecks)
    .orderBy(NEWEST_CHECK_FIRST)
    .limit(1)
  return newest?.row ?? 0
}

export const dbPageWatchStore: PageWatchStore = {
  list,
  get,
  create,
  update,
  remove,
  recordCheck,
  listChecks,
  listChangesSince,
  lastCheckRow,
}

/** The watch as the API returns it: the stored page text stays server-side. */
export function toPublicWatch(row: PageWatchRow) {
  const { lastContent: _content, ...rest } = row
  return rest
}

export type PublicPageWatch = ReturnType<typeof toPublicWatch>
