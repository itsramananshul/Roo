/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Persistence for playbooks: reusable procedures the agent can replay by name
 * (`skill`) and standing per-site knowledge (`site`).
 *
 * The same rows are read from three places: the settings page (CRUD routes),
 * the agent's playbook tools (lookup by a name the model may only roughly
 * remember), and each turn's prompt (site entries for the active tab). Name
 * lookup is therefore forgiving, and site lookup walks parent domains with the
 * same rule `site_rule` memory notes use (see site-domain.ts).
 */

import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { playbookScope } from '../action-cache/action-cache-recorder'
import { dbActionCacheStore } from '../action-cache/action-cache-store'
import { getDb } from '../db'
import { playbooks } from '../db/schema'
import { hostCandidates, normalizeDomain } from './site-domain'

export type PlaybookKind = 'skill' | 'site'
export const PLAYBOOK_KINDS = ['skill', 'site'] as const

export interface Playbook {
  id: string
  name: string
  kind: PlaybookKind
  /** Host for a site playbook ("github.com"); null for skills. */
  domain: string | null
  description: string
  /** Markdown instructions the agent follows. */
  steps: string
  sourceConversationId: string | null
  useCount: number
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface CreatePlaybookInput {
  name: string
  kind?: PlaybookKind
  domain?: string | null
  description?: string
  steps: string
  sourceConversationId?: string | null
}

export interface UpdatePlaybookInput {
  name?: string
  kind?: PlaybookKind
  domain?: string | null
  description?: string
  steps?: string
}

export interface ListPlaybooksOptions {
  kind?: PlaybookKind
  /** Exact stored domain (normalised before matching). */
  domain?: string
}

export interface PlaybookLookup {
  playbook: Playbook
  /** `exact` is a case-insensitive name match; `fuzzy` the best close match. */
  match: 'exact' | 'fuzzy'
}

export interface PlaybookStore {
  list(options?: ListPlaybooksOptions): Promise<Playbook[]>
  get(id: string): Promise<Playbook | null>
  /** Case-insensitive name lookup with a fuzzy fallback; null if nothing is close. */
  findByName(name: string, kind?: PlaybookKind): Promise<PlaybookLookup | null>
  create(input: CreatePlaybookInput): Promise<Playbook>
  update(id: string, patch: UpdatePlaybookInput): Promise<Playbook | null>
  delete(id: string): Promise<boolean>
  /** Site playbooks for the URL's host and its parent domains, most specific first. */
  siteEntriesForUrl(url: string): Promise<Playbook[]>
  recordUse(id: string): Promise<void>
  /** `base`, or `base (2)`, `base (3)`… whichever is free for that kind. */
  uniqueName(base: string, kind: PlaybookKind): Promise<string>
}

/** Raised when (kind, name) is already taken; routes map it to 409. */
export class PlaybookConflictError extends Error {
  constructor(name: string, kind: PlaybookKind) {
    super(`A ${kind} playbook named "${name}" already exists.`)
    this.name = 'PlaybookConflictError'
  }
}

/** Raised when a site playbook has no usable domain. */
export class PlaybookDomainError extends Error {
  constructor() {
    super('A site playbook needs a domain such as "github.com".')
    this.name = 'PlaybookDomainError'
  }
}

const COLUMNS = {
  id: playbooks.id,
  name: playbooks.name,
  kind: playbooks.kind,
  domain: playbooks.domain,
  description: playbooks.description,
  steps: playbooks.steps,
  sourceConversationId: playbooks.sourceConversationId,
  useCount: playbooks.useCount,
  lastUsedAt: playbooks.lastUsedAt,
  createdAt: playbooks.createdAt,
  updatedAt: playbooks.updatedAt,
}

/** Minimum similarity for a fuzzy name match to count. */
const FUZZY_THRESHOLD = 0.5

function tokens(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

/**
 * Similarity in [0, 1] between a requested and a stored name. Containment
 * wins outright ("expense" finds "Weekly expense report"); otherwise it is
 * token overlap, so word order and filler words matter little.
 */
export function nameSimilarity(query: string, name: string): number {
  const q = tokens(query).join(' ')
  const n = tokens(name).join(' ')
  if (!q || !n) return 0
  if (q === n) return 1
  if (n.includes(q) || q.includes(n)) {
    return (
      0.6 + 0.4 * (Math.min(q.length, n.length) / Math.max(q.length, n.length))
    )
  }
  const qs = new Set(q.split(' '))
  const ns = new Set(n.split(' '))
  let shared = 0
  for (const token of qs) {
    if (ns.has(token)) {
      shared++
      continue
    }
    // Plural/singular and small typos: a shared 4+ char prefix counts.
    for (const other of ns) {
      if (
        token.length >= 4 &&
        other.length >= 4 &&
        token.slice(0, 4) === other.slice(0, 4)
      ) {
        shared += 0.75
        break
      }
    }
  }
  return shared / Math.max(qs.size, ns.size)
}

function resolveDomain(
  kind: PlaybookKind,
  domain: string | null | undefined,
): string | null {
  const normalized = normalizeDomain(domain)
  if (kind === 'site' && !normalized) throw new PlaybookDomainError()
  return normalized
}

async function nameTaken(
  name: string,
  kind: PlaybookKind,
  exceptId?: string,
): Promise<boolean> {
  const rows = await getDb()
    .select({ id: playbooks.id })
    .from(playbooks)
    .where(
      and(
        eq(playbooks.kind, kind),
        sql`lower(${playbooks.name}) = lower(${name})`,
      ),
    )
  return rows.some((row) => row.id !== exceptId)
}

async function list(options: ListPlaybooksOptions = {}): Promise<Playbook[]> {
  const domain = options.domain ? normalizeDomain(options.domain) : undefined
  if (options.domain && !domain) return []
  return await getDb()
    .select(COLUMNS)
    .from(playbooks)
    .where(
      and(
        options.kind ? eq(playbooks.kind, options.kind) : undefined,
        domain ? eq(playbooks.domain, domain) : undefined,
      ),
    )
    .orderBy(asc(playbooks.kind), asc(sql`lower(${playbooks.name})`))
}

async function get(id: string): Promise<Playbook | null> {
  const [row] = await getDb()
    .select(COLUMNS)
    .from(playbooks)
    .where(eq(playbooks.id, id))
    .limit(1)
  return row ?? null
}

async function findByName(
  name: string,
  kind?: PlaybookKind,
): Promise<PlaybookLookup | null> {
  const trimmed = name.trim()
  if (!trimmed) return null
  const [exact] = await getDb()
    .select(COLUMNS)
    .from(playbooks)
    .where(
      and(
        kind ? eq(playbooks.kind, kind) : undefined,
        sql`lower(${playbooks.name}) = lower(${trimmed})`,
      ),
    )
    // A skill wins a tie with a site playbook of the same name: "run X" is
    // almost always a task.
    .orderBy(desc(sql`${playbooks.kind} = 'skill'`))
    .limit(1)
  if (exact) return { playbook: exact, match: 'exact' }

  // The table is user-curated and small, so scoring every row in memory is
  // cheaper than any index we could add for this.
  const candidates = await list(kind ? { kind } : {})
  let best: Playbook | null = null
  let bestScore = 0
  for (const candidate of candidates) {
    const score = Math.max(
      nameSimilarity(trimmed, candidate.name),
      // A site playbook is also findable by its domain.
      candidate.domain ? nameSimilarity(trimmed, candidate.domain) * 0.9 : 0,
    )
    if (score > bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best && bestScore >= FUZZY_THRESHOLD
    ? { playbook: best, match: 'fuzzy' }
    : null
}

async function create(input: CreatePlaybookInput): Promise<Playbook> {
  const kind = input.kind ?? 'skill'
  const name = input.name.trim()
  const domain = resolveDomain(kind, input.domain)
  // The unique index is case-sensitive; checking first keeps "Expenses" and
  // "expenses" from coexisting, which would make name lookup ambiguous.
  if (await nameTaken(name, kind)) throw new PlaybookConflictError(name, kind)
  const now = Date.now()
  const [row] = await getDb()
    .insert(playbooks)
    .values({
      id: crypto.randomUUID(),
      name,
      kind,
      domain,
      description: input.description?.trim() ?? '',
      steps: input.steps,
      sourceConversationId: input.sourceConversationId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning(COLUMNS)
  return row
}

async function update(
  id: string,
  patch: UpdatePlaybookInput,
): Promise<Playbook | null> {
  const current = await get(id)
  if (!current) return null
  const kind = patch.kind ?? current.kind
  const name = patch.name?.trim() ?? current.name
  const domain =
    patch.domain !== undefined || patch.kind !== undefined
      ? resolveDomain(
          kind,
          patch.domain !== undefined ? patch.domain : current.domain,
        )
      : current.domain
  if (
    (patch.name !== undefined || patch.kind !== undefined) &&
    (await nameTaken(name, kind, id))
  ) {
    throw new PlaybookConflictError(name, kind)
  }
  const [row] = await getDb()
    .update(playbooks)
    .set({
      name,
      kind,
      domain,
      ...(patch.description !== undefined && {
        description: patch.description.trim(),
      }),
      ...(patch.steps !== undefined && { steps: patch.steps }),
      updatedAt: Date.now(),
    })
    .where(eq(playbooks.id, id))
    .returning(COLUMNS)
  return row ?? null
}

async function remove(id: string): Promise<boolean> {
  const deleted = await getDb()
    .delete(playbooks)
    .where(eq(playbooks.id, id))
    .returning({ id: playbooks.id })
  // Its recorded steps hold what was typed; nothing can reach them any more.
  await dbActionCacheStore.deleteScope(playbookScope(id, '').scope)
  return deleted.length > 0
}

async function siteEntriesForUrl(url: string): Promise<Playbook[]> {
  const hosts = hostCandidates(url)
  if (!hosts.length) return []
  const rows = await getDb()
    .select(COLUMNS)
    .from(playbooks)
    .where(and(eq(playbooks.kind, 'site'), inArray(playbooks.domain, hosts)))
  // `hosts` is most-specific first, so a docs.github.com entry outranks a
  // github.com one; within a host, the most used come first.
  return rows.sort(
    (a, b) =>
      hosts.indexOf(a.domain ?? '') - hosts.indexOf(b.domain ?? '') ||
      b.useCount - a.useCount ||
      b.updatedAt - a.updatedAt,
  )
}

async function recordUse(id: string): Promise<void> {
  await getDb()
    .update(playbooks)
    .set({
      useCount: sql`${playbooks.useCount} + 1`,
      lastUsedAt: Date.now(),
    })
    .where(eq(playbooks.id, id))
}

async function uniqueName(base: string, kind: PlaybookKind): Promise<string> {
  const trimmed = base.trim() || 'Untitled playbook'
  if (!(await nameTaken(trimmed, kind))) return trimmed
  for (let n = 2; ; n++) {
    const candidate = `${trimmed} (${n})`
    if (!(await nameTaken(candidate, kind))) return candidate
  }
}

export const dbPlaybookStore: PlaybookStore = {
  list,
  get,
  findByName,
  create,
  update,
  delete: remove,
  siteEntriesForUrl,
  recordUse,
  uniqueName,
}
