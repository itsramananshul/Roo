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

import { and, asc, desc, eq, gt, inArray, type SQL, sql } from 'drizzle-orm'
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

/**
 * Per watch, the row number of a check. Only comparable within one watch: its
 * newest check is always kept, so its row numbers only go up, while deleting a
 * watch can free the highest numbers for checks of others.
 */
export type PageWatchRows = Record<string, number>

/** A changed check joined with its watch, for the extension's notifier. */
export interface PageWatchChange {
  /** Goes up in the order checks were added; `checkedAt` may not. */
  row: number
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
  /** Changed checks dated after `since` (epoch ms), in the order added. */
  listChangesSince(since: number): Promise<PageWatchChange[]>
  /**
   * Changed checks added after the given row of their watch, in the order
   * added, whatever their dates. A watch not listed returns all it has.
   */
  listChangesAfter(rows: PageWatchRows): Promise<PageWatchChange[]>
  /** The newest check row of every watch that has checks. */
  newestCheckRows(): Promise<PageWatchRows>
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

async function listChangesSince(since: number): Promise<PageWatchChange[]> {
  return listChanges(gt(pageWatchChecks.checkedAt, since))
}

async function listChangesAfter(
  rows: PageWatchRows,
): Promise<PageWatchChange[]> {
  const handledRow = sql`(
    SELECT value FROM json_each(${JSON.stringify(rows)})
    WHERE key = ${pageWatchChecks.watchId}
  )`
  return listChanges(gt(CHECK_ROW, sql`coalesce(${handledRow}, 0)`))
}

async function listChanges(which: SQL): Promise<PageWatchChange[]> {
  return getDb()
    .select({
      row: CHECK_ROW,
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
    .where(and(eq(pageWatchChecks.changed, true), which))
    .orderBy(asc(CHECK_ROW))
    .limit(MAX_CHANGES_PER_POLL)
    .all()
}

async function newestCheckRows(): Promise<PageWatchRows> {
  const newest = await getDb()
    .select({
      watchId: pageWatchChecks.watchId,
      row: sql<number>`max(${CHECK_ROW})`,
    })
    .from(pageWatchChecks)
    .groupBy(pageWatchChecks.watchId)
    .all()
  return Object.fromEntries(newest.map(({ watchId, row }) => [watchId, row]))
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
  listChangesAfter,
  newestCheckRows,
}

/** The watch as the API returns it: the stored page text stays server-side. */
export function toPublicWatch(row: PageWatchRow) {
  const { lastContent: _content, ...rest } = row
  return rest
}

export type PublicPageWatch = ReturnType<typeof toPublicWatch>
