/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Persistence for the deterministic action cache (schema/action-cache.ts).
 *
 * A scope's entries are an ordered list of CachedActions. They are written
 * when a recorded playbook or scheduled run is complete
 * (action-cache-recorder.ts), by a saved human demonstration, and rewritten in place when replay heals or
 * refreshes a step. Entries stamped with an older scope version (the playbook
 * was edited since) are dropped the first time they are read.
 */

import {
  type CachedAction,
  cacheKey,
  describeAction,
} from '@roo/browser-mcp/action-cache/cached-action'
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm'
import { getDb } from '../db'
import { actionCacheEntries } from '../db/schema'

export type ActionCacheStatus = 'model' | 'hit' | 'healed'

export interface ActionCacheEntry {
  stepIndex: number
  instruction: string
  action: CachedAction
  cacheKey: string
  lastStatus: ActionCacheStatus
  hitCount: number
  healCount: number
}

export interface ActionCacheStore {
  /** Valid entries in step order; drops the scope if its version is stale. */
  entries(scope: string, version: string): Promise<ActionCacheEntry[]>
  /** Replaces a scope with a new recording. */
  replaceScope(
    scope: string,
    version: string,
    actions: readonly CachedAction[],
  ): Promise<void>
  /**
   * Writes recorded steps from `from` on and, unless `keepRest`, drops the
   * ones after them. Does nothing when the steps before `from` are no longer
   * the ones the recording continued (deleted, or an edited playbook).
   */
  writeSteps(
    scope: string,
    version: string,
    from: number,
    actions: readonly CachedAction[],
    options?: { keepRest?: boolean },
  ): Promise<void>
  /** Writes one step (a refreshed or healed action). */
  putStep(
    scope: string,
    version: string,
    stepIndex: number,
    action: CachedAction,
    status: ActionCacheStatus,
  ): Promise<void>
  /**
   * Removes one step that no longer applies and shifts the later steps down
   * by one. Does nothing when the stored steps are no longer the version read.
   */
  removeStep(scope: string, version: string, stepIndex: number): Promise<void>
  /** Counts a replay outcome for a step that was not rewritten. */
  markStatus(
    scope: string,
    stepIndex: number,
    status: ActionCacheStatus,
  ): Promise<void>
  deleteScope(scope: string): Promise<void>
}

function parseAction(raw: string): CachedAction | null {
  try {
    const value = JSON.parse(raw) as CachedAction
    return value && typeof value.kind === 'string' ? value : null
  } catch {
    return null
  }
}

function rowValues(
  scope: string,
  version: string,
  stepIndex: number,
  action: CachedAction,
  status: ActionCacheStatus,
  now: number,
) {
  return {
    scope,
    scopeVersion: version,
    stepIndex,
    cacheKey: cacheKey(scope, stepIndex, action),
    instruction: describeAction(action),
    action: JSON.stringify(action),
    urlPattern: action.locator?.urlPattern ?? '',
    lastStatus: status,
    updatedAt: now,
  }
}

/** Whether steps from `from` on still belong after the stored `rows`. */
function continues(
  rows: ReadonlyArray<{ version: string }>,
  version: string,
  from: number,
): boolean {
  return rows.length >= from && rows.every((row) => row.version === version)
}

export const dbActionCacheStore: ActionCacheStore = {
  async entries(scope, version) {
    const db = getDb()
    const rows = db
      .select()
      .from(actionCacheEntries)
      .where(eq(actionCacheEntries.scope, scope))
      .orderBy(asc(actionCacheEntries.stepIndex))
      .all()
    if (rows.some((row) => row.scopeVersion !== version)) {
      db.delete(actionCacheEntries)
        .where(eq(actionCacheEntries.scope, scope))
        .run()
      return []
    }
    const out: ActionCacheEntry[] = []
    for (const row of rows) {
      const action = parseAction(row.action)
      // A row that no longer parses makes the whole sequence unreliable.
      if (!action) {
        db.delete(actionCacheEntries)
          .where(eq(actionCacheEntries.scope, scope))
          .run()
        return []
      }
      out.push({
        stepIndex: row.stepIndex,
        instruction: row.instruction,
        action,
        cacheKey: row.cacheKey,
        lastStatus: row.lastStatus,
        hitCount: row.hitCount,
        healCount: row.healCount,
      })
    }
    return out
  },

  async replaceScope(scope, version, actions) {
    const db = getDb()
    const now = Date.now()
    db.transaction((tx) => {
      tx.delete(actionCacheEntries)
        .where(eq(actionCacheEntries.scope, scope))
        .run()
      actions.forEach((action, index) => {
        tx.insert(actionCacheEntries)
          .values({
            id: crypto.randomUUID(),
            createdAt: now,
            ...rowValues(scope, version, index, action, 'model', now),
          })
          .run()
      })
    })
  },

  async writeSteps(scope, version, from, actions, options = {}) {
    const now = Date.now()
    const inScope = eq(actionCacheEntries.scope, scope)
    // It reads first. SQLite fails such a transaction at once when another Roo
    // is writing, unless it asks for the write lock from the start.
    getDb().transaction(
      (tx) => {
        const rows = tx
          .select({ version: actionCacheEntries.scopeVersion })
          .from(actionCacheEntries)
          .where(inScope)
          .all()
        if (!continues(rows, version, from)) return
        const replaced = [inScope, gte(actionCacheEntries.stepIndex, from)]
        if (options.keepRest) {
          replaced.push(lt(actionCacheEntries.stepIndex, from + actions.length))
        }
        tx.delete(actionCacheEntries)
          .where(and(...replaced))
          .run()
        actions.forEach((action, offset) => {
          tx.insert(actionCacheEntries)
            .values({
              id: crypto.randomUUID(),
              createdAt: now,
              ...rowValues(scope, version, from + offset, action, 'model', now),
            })
            .run()
        })
      },
      { behavior: 'immediate' },
    )
  },

  async putStep(scope, version, stepIndex, action, status) {
    const now = Date.now()
    const values = rowValues(scope, version, stepIndex, action, status, now)
    getDb()
      .insert(actionCacheEntries)
      .values({ id: crypto.randomUUID(), createdAt: now, ...values })
      .onConflictDoUpdate({
        target: [actionCacheEntries.scope, actionCacheEntries.stepIndex],
        set: {
          ...values,
          hitCount:
            status === 'hit'
              ? sql`${actionCacheEntries.hitCount} + 1`
              : actionCacheEntries.hitCount,
          healCount:
            status === 'healed'
              ? sql`${actionCacheEntries.healCount} + 1`
              : actionCacheEntries.healCount,
        },
      })
      .run()
  },

  async markStatus(scope, stepIndex, status) {
    getDb()
      .update(actionCacheEntries)
      .set({
        lastStatus: status,
        updatedAt: Date.now(),
        ...(status === 'hit' && {
          hitCount: sql`${actionCacheEntries.hitCount} + 1`,
        }),
        ...(status === 'healed' && {
          healCount: sql`${actionCacheEntries.healCount} + 1`,
        }),
      })
      .where(
        and(
          eq(actionCacheEntries.scope, scope),
          eq(actionCacheEntries.stepIndex, stepIndex),
        ),
      )
      .run()
  },

  async removeStep(scope, version, stepIndex) {
    getDb().transaction(
      (tx) => {
        const rows = tx
          .select()
          .from(actionCacheEntries)
          .where(eq(actionCacheEntries.scope, scope))
          .orderBy(asc(actionCacheEntries.stepIndex))
          .all()
        if (
          rows.length <= stepIndex ||
          rows.some((row) => row.scopeVersion !== version)
        )
          return
        const target = rows.find((row) => row.stepIndex === stepIndex)
        if (!target) return
        const actions = new Map<string, CachedAction>()
        for (const row of rows) {
          const parsed = parseAction(row.action)
          if (!parsed) return
          actions.set(row.id, parsed)
        }
        tx.delete(actionCacheEntries)
          .where(
            and(
              eq(actionCacheEntries.scope, scope),
              eq(actionCacheEntries.stepIndex, stepIndex),
            ),
          )
          .run()
        const now = Date.now()
        for (const row of rows) {
          if (row.stepIndex <= stepIndex) continue
          const nextIndex = row.stepIndex - 1
          const action = actions.get(row.id) as CachedAction
          tx.update(actionCacheEntries)
            .set({
              stepIndex: nextIndex,
              cacheKey: cacheKey(scope, nextIndex, action),
              updatedAt: now,
            })
            .where(eq(actionCacheEntries.id, row.id))
            .run()
        }
      },
      { behavior: 'immediate' },
    )
  },
  async deleteScope(scope) {
    getDb()
      .delete(actionCacheEntries)
      .where(eq(actionCacheEntries.scope, scope))
      .run()
  },
}

/** In-memory store with the same semantics, for tests. */
export function createMemoryActionCacheStore(): ActionCacheStore & {
  rows: Map<string, Array<ActionCacheEntry & { version: string }>>
} {
  const rows = new Map<string, Array<ActionCacheEntry & { version: string }>>()
  const entry = (
    scope: string,
    version: string,
    stepIndex: number,
    action: CachedAction,
    status: ActionCacheStatus,
  ) => ({
    stepIndex,
    version,
    instruction: describeAction(action),
    action,
    cacheKey: cacheKey(scope, stepIndex, action),
    lastStatus: status,
    hitCount: 0,
    healCount: 0,
  })
  return {
    rows,
    async entries(scope, version) {
      const list = rows.get(scope) ?? []
      if (list.some((row) => row.version !== version)) {
        rows.delete(scope)
        return []
      }
      return [...list].sort((a, b) => a.stepIndex - b.stepIndex)
    },
    async replaceScope(scope, version, actions) {
      rows.set(
        scope,
        actions.map((action, index) =>
          entry(scope, version, index, action, 'model'),
        ),
      )
    },
    async writeSteps(scope, version, from, actions, options = {}) {
      const list = rows.get(scope) ?? []
      if (!continues(list, version, from)) return
      const end = options.keepRest ? from + actions.length : Infinity
      rows.set(scope, [
        ...list.filter((row) => row.stepIndex < from || row.stepIndex >= end),
        ...actions.map((action, offset) =>
          entry(scope, version, from + offset, action, 'model'),
        ),
      ])
    },
    async putStep(scope, version, stepIndex, action, status) {
      const list = rows.get(scope) ?? []
      const previous = list.find((row) => row.stepIndex === stepIndex)
      const next = entry(scope, version, stepIndex, action, status)
      next.hitCount = (previous?.hitCount ?? 0) + (status === 'hit' ? 1 : 0)
      next.healCount =
        (previous?.healCount ?? 0) + (status === 'healed' ? 1 : 0)
      rows.set(scope, [
        ...list.filter((row) => row.stepIndex !== stepIndex),
        next,
      ])
    },
    async removeStep(scope, version, stepIndex) {
      const list = rows.get(scope) ?? []
      if (
        list.length <= stepIndex ||
        list.some((row) => row.version !== version)
      )
        return
      if (!list.some((row) => row.stepIndex === stepIndex)) return
      rows.set(
        scope,
        list
          .filter((row) => row.stepIndex !== stepIndex)
          .map((row) => {
            if (row.stepIndex < stepIndex) return row
            const next = row.stepIndex - 1
            return {
              ...row,
              stepIndex: next,
              cacheKey: cacheKey(scope, next, row.action),
            }
          })
          .sort((a, b) => a.stepIndex - b.stepIndex),
      )
    },
    async markStatus(scope, stepIndex, status) {
      const row = rows.get(scope)?.find((each) => each.stepIndex === stepIndex)
      if (!row) return
      row.lastStatus = status
      if (status === 'hit') row.hitCount++
      if (status === 'healed') row.healCount++
    },
    async deleteScope(scope) {
      rows.delete(scope)
    },
  }
}
