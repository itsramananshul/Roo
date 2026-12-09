/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Persistence for site recipes (schema/site-recipes.ts). A recipe's steps
 * are an action-cache scope, `site:<id>`, so replay, selector refresh and
 * hit counting work exactly as for playbooks; this store keeps the per-site
 * index, the replay record, and the per-site cap.
 */

import type { CachedAction } from '@roo/browser-mcp/action-cache/cached-action'
import { and, eq, sql } from 'drizzle-orm'
import { getDb } from '../db'
import { siteRecipes } from '../db/schema'
import {
  type ActionCacheStore,
  createMemoryActionCacheStore,
  dbActionCacheStore,
} from './action-cache-store'

/** Recipes kept per origin; the least recently used go first past this. */
export const MAX_RECIPES_PER_ORIGIN = 12
/** Failed replays in a row after which a recipe is no longer offered. */
export const MAX_FAILURE_STREAK = 2

export interface SiteRecipe {
  id: string
  origin: string
  requestKey: string
  summary: string
  stepCount: number
  successCount: number
  failureCount: number
  failureStreak: number
  /** False once the recipe keeps failing: it is kept but not suggested. */
  offered: boolean
  createdAt: number
  lastUsedAt: number | null
}

export interface SaveSiteRecipeInput {
  origin: string
  requestKey: string
  summary: string
  actions: readonly CachedAction[]
}

export type RecipeOutcome = 'success' | 'failure' | 'used'

export interface SiteRecipeStore {
  /**
   * Saves a recording for (origin, request key), replacing an older one for
   * the same pair, and evicts past the per-origin cap.
   */
  save(input: SaveSiteRecipeInput): Promise<SiteRecipe>
  forOrigin(origin: string): Promise<SiteRecipe[]>
  get(id: string): Promise<SiteRecipe | undefined>
  /** The recipe's saved steps, in order (empty for an unknown id). */
  steps(id: string): Promise<CachedAction[]>
  /** Counts one replay: completed, stopped on a mismatch, or neither. */
  recordOutcome(id: string, outcome: RecipeOutcome): Promise<void>
  delete(id: string): Promise<void>
  /** How many recipes are kept, on every site. */
  count(): Promise<number>
  /** Forgets every recipe and its steps; returns how many there were. */
  clearAll(): Promise<number>
}

export function recipeScope(id: string): string {
  return `site:${id}`
}

function newRecipeId(): string {
  return `r${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`
}

type RecipeFields = Omit<SiteRecipe, 'offered'>

function withOffered(row: RecipeFields): SiteRecipe {
  return { ...row, offered: row.failureStreak < MAX_FAILURE_STREAK }
}

/**
 * The recipes to drop so `keep` fits under the cap: ones no longer offered
 * first, then the least recently used (or created).
 */
export function recipesToEvict(
  recipes: readonly SiteRecipe[],
  keepId: string,
  cap = MAX_RECIPES_PER_ORIGIN,
): SiteRecipe[] {
  const others = recipes.filter((recipe) => recipe.id !== keepId)
  const excess = others.length + 1 - cap
  if (excess <= 0) return []
  return [...others]
    .sort(
      (a, b) =>
        Number(a.offered) - Number(b.offered) ||
        (a.lastUsedAt ?? a.createdAt) - (b.lastUsedAt ?? b.createdAt),
    )
    .slice(0, excess)
}

export function createDbSiteRecipeStore(
  cache: ActionCacheStore = dbActionCacheStore,
): SiteRecipeStore {
  const rowsFor = (origin: string) =>
    getDb()
      .select()
      .from(siteRecipes)
      .where(eq(siteRecipes.origin, origin))
      .all()
      .map(withOffered)

  const store: SiteRecipeStore = {
    async save(input) {
      const db = getDb()
      const now = Date.now()
      const existing = db
        .select()
        .from(siteRecipes)
        .where(
          and(
            eq(siteRecipes.origin, input.origin),
            eq(siteRecipes.requestKey, input.requestKey),
          ),
        )
        .get()
      const id = existing?.id ?? newRecipeId()
      await cache.replaceScope(recipeScope(id), '', input.actions)
      // A new recording starts a fresh replay record.
      const values = {
        summary: input.summary,
        stepCount: input.actions.length,
        successCount: 0,
        failureCount: 0,
        failureStreak: 0,
        updatedAt: now,
      }
      if (existing) {
        db.update(siteRecipes).set(values).where(eq(siteRecipes.id, id)).run()
      } else {
        db.insert(siteRecipes)
          .values({
            id,
            origin: input.origin,
            requestKey: input.requestKey,
            createdAt: now,
            lastUsedAt: null,
            ...values,
          })
          .run()
      }
      for (const evicted of recipesToEvict(rowsFor(input.origin), id)) {
        await store.delete(evicted.id)
      }
      const saved = await store.get(id)
      if (!saved) throw new Error('site recipe vanished after save')
      return saved
    },

    async forOrigin(origin) {
      return rowsFor(origin)
    },

    async get(id) {
      const row = getDb()
        .select()
        .from(siteRecipes)
        .where(eq(siteRecipes.id, id))
        .get()
      return row ? withOffered(row) : undefined
    },

    async steps(id) {
      return (await cache.entries(recipeScope(id), '')).map(
        (entry) => entry.action,
      )
    },

    async recordOutcome(id, outcome) {
      getDb()
        .update(siteRecipes)
        .set({
          lastUsedAt: Date.now(),
          ...(outcome === 'success' && {
            successCount: sql`${siteRecipes.successCount} + 1`,
            failureStreak: 0,
          }),
          ...(outcome === 'failure' && {
            failureCount: sql`${siteRecipes.failureCount} + 1`,
            failureStreak: sql`${siteRecipes.failureStreak} + 1`,
          }),
        })
        .where(eq(siteRecipes.id, id))
        .run()
    },

    async delete(id) {
      getDb().delete(siteRecipes).where(eq(siteRecipes.id, id)).run()
      await cache.deleteScope(recipeScope(id))
    },

    async count() {
      return getDb().select({ id: siteRecipes.id }).from(siteRecipes).all()
        .length
    },

    async clearAll() {
      const ids = getDb()
        .select({ id: siteRecipes.id })
        .from(siteRecipes)
        .all()
        .map((row) => row.id)
      for (const id of ids) await store.delete(id)
      return ids.length
    },
  }
  return store
}

export const dbSiteRecipeStore = createDbSiteRecipeStore()

/** In-memory store with the same semantics, for tests. */
export function createMemorySiteRecipeStore(
  cache: ActionCacheStore = createMemoryActionCacheStore(),
): SiteRecipeStore & { recipes: Map<string, RecipeFields> } {
  const recipes = new Map<string, RecipeFields>()
  let clock = 0
  const now = () => ++clock
  const store = {
    recipes,
    async save(input: SaveSiteRecipeInput) {
      const existing = [...recipes.values()].find(
        (recipe) =>
          recipe.origin === input.origin &&
          recipe.requestKey === input.requestKey,
      )
      const id = existing?.id ?? newRecipeId()
      await cache.replaceScope(recipeScope(id), '', input.actions)
      recipes.set(id, {
        id,
        origin: input.origin,
        requestKey: input.requestKey,
        summary: input.summary,
        stepCount: input.actions.length,
        successCount: 0,
        failureCount: 0,
        failureStreak: 0,
        createdAt: existing?.createdAt ?? now(),
        lastUsedAt: existing?.lastUsedAt ?? null,
      })
      const all = await store.forOrigin(input.origin)
      for (const evicted of recipesToEvict(all, id)) {
        await store.delete(evicted.id)
      }
      return withOffered(recipes.get(id) as RecipeFields)
    },
    async forOrigin(origin: string) {
      return [...recipes.values()]
        .filter((recipe) => recipe.origin === origin)
        .map(withOffered)
    },
    async get(id: string) {
      const recipe = recipes.get(id)
      return recipe ? withOffered(recipe) : undefined
    },
    async steps(id: string) {
      return (await cache.entries(recipeScope(id), '')).map(
        (entry) => entry.action,
      )
    },
    async recordOutcome(id: string, outcome: RecipeOutcome) {
      const recipe = recipes.get(id)
      if (!recipe) return
      recipe.lastUsedAt = now()
      if (outcome === 'success') {
        recipe.successCount++
        recipe.failureStreak = 0
      } else if (outcome === 'failure') {
        recipe.failureCount++
        recipe.failureStreak++
      }
    },
    async delete(id: string) {
      recipes.delete(id)
      await cache.deleteScope(recipeScope(id))
    },
    async count() {
      return recipes.size
    },
    async clearAll() {
      const ids = [...recipes.keys()]
      for (const id of ids) await store.delete(id)
      return ids.length
    },
  }
  return store
}
