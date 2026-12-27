/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { getDb } from '../db'
import {
  type ConversationSummaryRow,
  conversationSummaries,
  type MemoryNoteRow,
  memoryNotes,
  memorySettings,
} from '../db/schema'
import {
  displayHost,
  hostCandidates,
  normalizeDomain,
} from '../playbooks/site-domain'
import { assertNoSecrets, redactSecrets } from './credential-guard'

/** Every note kind, in the order the settings page lists them. */
export const MEMORY_NOTE_KINDS = [
  'fact',
  'preference',
  'project',
  'instruction',
  'site_rule',
  'person',
] as const

export type MemoryNoteKind = (typeof MEMORY_NOTE_KINDS)[number]
export type MemoryNoteSource = 'auto' | 'explicit'

export interface MemoryNote {
  id: string
  text: string
  kind: MemoryNoteKind
  source: MemoryNoteSource
  conversationId: string | null
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
  useCount: number
  pinned: boolean
  /**
   * Lowercased host a `site_rule` applies to ("github.com"); null for notes
   * that apply everywhere.
   */
  scope: string | null
}

export interface ConversationSummary {
  conversationId: string
  summary: string
  topics: string[]
  createdAt: number
  updatedAt: number
}

export interface MemorySettings {
  notesEnabled: boolean
  historyEnabled: boolean
}

export interface AddMemoryNoteInput {
  text: string
  kind?: MemoryNoteKind
  source?: MemoryNoteSource
  conversationId?: string | null
  pinned?: boolean
  /** Host for a `site_rule`; normalised before storage. */
  scope?: string | null
}

export interface UpdateMemoryNoteInput {
  text?: string
  kind?: MemoryNoteKind
  pinned?: boolean
  scope?: string | null
}

export interface UpsertSummaryInput {
  conversationId: string
  summary: string
  topics?: string[]
}

/**
 * Standing knowledge for the site the active tab is on. Rules come from
 * `site_rule` notes; playbooks are filled in by the memory service from the
 * playbook store, so the store never depends on playbooks.
 */
export interface SiteKnowledge {
  /** The host shown to the model, e.g. "github.com". */
  domain: string
  rules: MemoryNote[]
  playbooks: SitePlaybookContext[]
}

/** The slice of a site playbook a turn's prompt carries. */
export interface SitePlaybookContext {
  name: string
  description: string
  steps: string
}

export interface MemoryRetrieval {
  notes: MemoryNote[]
  summaries: ConversationSummary[]
  /** Present only when the active tab's site has rules or playbooks. */
  site?: SiteKnowledge
  /**
   * Host of the tab the turn ran on, whether or not it had site knowledge.
   * The extractor scopes a newly learned `site_rule` to it.
   */
  activeDomain?: string
}

export interface MemoryRetrieveOptions {
  /** URL of the active tab; selects which `site_rule` notes apply. */
  url?: string
}

export interface ListNotesOptions {
  query?: string
  limit?: number
  kind?: MemoryNoteKind
  /** Match the last word as a prefix; on for the search box, off for recall. */
  prefix?: boolean
}

export interface MemoryStore {
  getSettings(): Promise<MemorySettings>
  updateSettings(patch: Partial<MemorySettings>): Promise<MemorySettings>
  listNotes(options?: ListNotesOptions): Promise<MemoryNote[]>
  getNote(id: string): Promise<MemoryNote | null>
  addNote(input: AddMemoryNoteInput): Promise<MemoryNote>
  updateNote(
    id: string,
    patch: UpdateMemoryNoteInput,
  ): Promise<MemoryNote | null>
  deleteNote(id: string): Promise<boolean>
  listSummaries(limit?: number): Promise<ConversationSummary[]>
  getSummary(conversationId: string): Promise<ConversationSummary | null>
  upsertSummary(input: UpsertSummaryInput): Promise<ConversationSummary>
  /**
   * The notes and summaries a turn should see: pinned notes always, plus the
   * best keyword matches, with each preference switch applied. `site_rule`
   * notes never ride along with keyword matches: they appear only under
   * `site`, and only when `options.url` is on their host.
   */
  retrieve(
    conversationId: string,
    query: string,
    options?: MemoryRetrieveOptions,
  ): Promise<MemoryRetrieval>
  /** `site_rule` notes whose scope is the URL's host or a parent domain. */
  listSiteRules(url: string): Promise<MemoryNote[]>
  markNotesUsed(ids: string[]): Promise<void>
}

const SETTINGS_ID = 'default'
const NOTE_COLUMNS = {
  id: memoryNotes.id,
  text: memoryNotes.text,
  kind: memoryNotes.kind,
  source: memoryNotes.source,
  conversationId: memoryNotes.conversationId,
  createdAt: memoryNotes.createdAt,
  updatedAt: memoryNotes.updatedAt,
  lastUsedAt: memoryNotes.lastUsedAt,
  useCount: memoryNotes.useCount,
  pinned: memoryNotes.pinned,
  scope: memoryNotes.scope,
}
const SUMMARY_COLUMNS = {
  conversationId: conversationSummaries.conversationId,
  summary: conversationSummaries.summary,
  topics: conversationSummaries.topics,
  createdAt: conversationSummaries.createdAt,
  updatedAt: conversationSummaries.updatedAt,
}

/** How many notes a single turn injects, pinned ones included. */
const MAX_TURN_NOTES = 12
const MAX_TURN_SUMMARIES = 4
const MAX_PINNED_NOTES = 8
const MAX_FTS_TERMS = 16
const MAX_SITE_RULES = 10

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'you',
  'your',
  'is',
  'it',
  'to',
  'of',
  'in',
  'on',
  'at',
  'be',
  'do',
  'we',
  'my',
  'me',
  'or',
  'an',
  'as',
  'so',
  'if',
  'by',
  'up',
  'no',
  'with',
  'that',
  'this',
  'what',
  'how',
  'can',
  'please',
  'about',
  'from',
  'have',
  'are',
  'was',
  'were',
  'will',
  'would',
  'should',
  'could',
  'does',
  'did',
  'not',
  'but',
  'our',
  'its',
  'into',
  'than',
  'then',
  'them',
  'they',
  'there',
  'here',
  'when',
  'where',
])

/**
 * Builds an FTS5 query that cannot fail on punctuation.
 *
 * Every user message eventually reaches this, so the input is arbitrary: a
 * lone `"` or `NEAR(` is valid MATCH syntax and would throw. Quoting each
 * token makes FTS treat them as literals, and OR (not implicit AND) keeps a
 * note that matches one important word, which is what recall wants.
 */
export function buildFtsQuery(
  text: string,
  options: { prefixLast?: boolean } = {},
): string | null {
  const raw = text
    .normalize('NFC')
    .toLowerCase()
    .normalize('NFC')
    .match(/[\p{L}\p{M}\p{N}]+/gu)
  if (!raw?.length) return null
  const meaningful = raw.filter((token) => token.length > 1)
  const useful = meaningful.filter((token) => !STOP_WORDS.has(token))
  // A query of only short or filler words still searches for what was typed.
  const tokens = useful.length > 0 ? useful : meaningful
  if (!tokens.length) return null

  const unique = [...new Set(tokens)].slice(0, MAX_FTS_TERMS)
  return unique
    .map((token, index) => {
      const quoted = `"${token.replaceAll('"', '""')}"`
      return options.prefixLast && index === unique.length - 1
        ? `${quoted}*`
        : quoted
    })
    .join(' OR ')
}

/**
 * CJK and other scripts written without spaces between words are stored by
 * unicode61 as one token per run, so only an identical run matches. Without
 * changing the index, bigrams of the query's runs are also matched as
 * substrings.
 */
const UNSPACED_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu

export function cjkSubstrings(text: string): string[] {
  const pieces = new Set<string>()
  for (const [run] of text.matchAll(UNSPACED_RUN)) {
    const chars = [...run]
    if (chars.length === 1) {
      pieces.add(chars[0])
      continue
    }
    for (let i = 0; i < chars.length - 1; i++) {
      pieces.add(chars[i] + chars[i + 1])
    }
  }
  return [...pieces].slice(0, MAX_FTS_TERMS)
}

function likePattern(piece: string): string {
  return `%${piece.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')}%`
}

function toMemoryNote(row: MemoryNoteRow): MemoryNote {
  // Raw rows carry the integer 0/1 that SQLite stores for the boolean column.
  return { ...row, pinned: Boolean(row.pinned) }
}

function toConversationSummary(
  row: ConversationSummaryRow,
): ConversationSummary {
  return {
    ...row,
    // The column is JSON text at rest; raw reads bypass Drizzle's mapping.
    topics:
      typeof row.topics === 'string' ? JSON.parse(row.topics) : row.topics,
  }
}

const DEFAULT_SETTINGS: MemorySettings = {
  notesEnabled: true,
  historyEnabled: true,
}

const FAILURE_CONDITION =
  /\b(?:if|when|whenever|once|any\s*time|in\s*case)\b[^.!?\n]{0,100}?\b(?:fail|fails|failed|failing|can'?t|cannot|unable|not able|blocked|stuck|doesn'?t work|does not work)\b/i
const STOP_RESPONSE =
  /\b(?:stop|stops|stopping|pause|wait|give up|ask\s+(?:me|the user)|check with\s+(?:me|the user)|tell\s+(?:me|the user)|don'?t retry|do not retry|never retry|without retrying|rather than retrying)\b/i

/** Kinds that tell the agent how to behave; facts about people stay. */
const BEHAVIOUR_KINDS: ReadonlySet<MemoryNoteKind> = new Set([
  'instruction',
  'preference',
  'site_rule',
])

/**
 * A rule telling the agent to stop, wait or ask when something fails. The
 * access mode decides that (agent/access-mode-rules.ts); a learned note like
 * this once made Full access stop at every failed click, in every chat.
 */
export function isStopOnFailureRule(note: {
  kind: MemoryNoteKind
  text: string
}): boolean {
  return (
    BEHAVIOUR_KINDS.has(note.kind) &&
    FAILURE_CONDITION.test(note.text) &&
    STOP_RESPONSE.test(note.text)
  )
}

/** Learned stop-on-failure rules never reach a prompt; the user's own do. */
export function shownToAgent(note: MemoryNote): boolean {
  return note.source !== 'auto' || !isStopOnFailureRule(note)
}

async function getSettings(): Promise<MemorySettings> {
  const [row] = await getDb()
    .select({
      notesEnabled: memorySettings.notesEnabled,
      historyEnabled: memorySettings.historyEnabled,
    })
    .from(memorySettings)
    .where(eq(memorySettings.id, SETTINGS_ID))
    .limit(1)
  return row ?? DEFAULT_SETTINGS
}

async function updateSettings(
  patch: Partial<MemorySettings>,
): Promise<MemorySettings> {
  const current = await getSettings()
  const next: MemorySettings = { ...current, ...patch }
  await getDb()
    .insert(memorySettings)
    .values({ id: SETTINGS_ID, ...next, updatedAt: Date.now() })
    .onConflictDoUpdate({
      target: memorySettings.id,
      set: { ...next, updatedAt: Date.now() },
    })
  return next
}

async function listNotes(
  options: ListNotesOptions = {},
): Promise<MemoryNote[]> {
  const limit = options.limit ?? 200
  const query = options.query?.trim()
  if (query) {
    const match = buildFtsQuery(query, {
      prefixLast: options.prefix !== false,
    })
    // A search with no indexable terms matches nothing; falling back to the
    // unfiltered list would make a nonsense query look like "show everything".
    if (!match && !cjkSubstrings(query).length) {
      return []
    }
    return await findNotes(query, limit, options.kind, match)
  }

  return await getDb()
    .select(NOTE_COLUMNS)
    .from(memoryNotes)
    .where(options.kind ? eq(memoryNotes.kind, options.kind) : undefined)
    .orderBy(desc(memoryNotes.updatedAt))
    .limit(limit)
}

async function findNotes(
  query: string,
  limit: number,
  kind?: MemoryNoteKind,
  match = buildFtsQuery(query),
): Promise<MemoryNote[]> {
  const results: MemoryNote[] = []
  const seen = new Set<string>()
  if (match) {
    const kindFilter = kind ? sql`AND n.kind = ${kind}` : sql``
    const rows = await getDb().all<MemoryNoteRow>(sql`
      SELECT
        n.id AS id,
        n.text AS text,
        n.kind AS kind,
        n.source AS source,
        n.conversation_id AS conversationId,
        n.created_at AS createdAt,
        n.updated_at AS updatedAt,
        n.last_used_at AS lastUsedAt,
        n.use_count AS useCount,
        n.pinned AS pinned,
        n.scope AS scope
      FROM memory_notes_fts f
      JOIN memory_notes n ON n.rowid = f.rowid
      WHERE memory_notes_fts MATCH ${match} ${kindFilter}
      ORDER BY bm25(memory_notes_fts)
      LIMIT ${limit}
    `)
    for (const row of rows) {
      const note = toMemoryNote(row)
      seen.add(note.id)
      results.push(note)
    }
  }

  const pieces = cjkSubstrings(query)
  if (results.length < limit && pieces.length) {
    const kindFilter = kind ? sql`AND n.kind = ${kind}` : sql``
    const likes = sql.join(
      pieces.map((piece) => sql`n.text LIKE ${likePattern(piece)} ESCAPE '!'`),
      sql` OR `,
    )
    const rows = await getDb().all<MemoryNoteRow>(sql`
      SELECT
        n.id AS id,
        n.text AS text,
        n.kind AS kind,
        n.source AS source,
        n.conversation_id AS conversationId,
        n.created_at AS createdAt,
        n.updated_at AS updatedAt,
        n.last_used_at AS lastUsedAt,
        n.use_count AS useCount,
        n.pinned AS pinned,
        n.scope AS scope
      FROM memory_notes n
      WHERE (${likes}) ${kindFilter}
      ORDER BY n.updated_at DESC
      LIMIT ${limit}
    `)
    for (const row of rows) {
      const note = toMemoryNote(row)
      if (seen.has(note.id)) continue
      seen.add(note.id)
      results.push(note)
      if (results.length >= limit) break
    }
  }
  return results
}

async function getNote(id: string): Promise<MemoryNote | null> {
  const [row] = await getDb()
    .select(NOTE_COLUMNS)
    .from(memoryNotes)
    .where(eq(memoryNotes.id, id))
    .limit(1)
  return row ?? null
}

/**
 * Stored form of a note's scope: a normalised host, or null. Scope only means
 * something for `site_rule`; other kinds keep whatever host the caller gave so
 * the inspector can show it, but retrieval ignores it.
 */
function normalizeScope(scope: string | null | undefined): string | null {
  return normalizeDomain(scope)
}

/**
 * Persists a note. The credential guard runs here, below every caller (the
 * extractor, the routes, agent tools), so no path can store a secret.
 */
async function addNote(input: AddMemoryNoteInput): Promise<MemoryNote> {
  assertNoSecrets(input.text)
  const kind = input.kind ?? 'fact'
  const scope = normalizeScope(input.scope)
  const [existing] = await getDb()
    .select(NOTE_COLUMNS)
    .from(memoryNotes)
    .where(
      and(
        eq(memoryNotes.text, input.text),
        eq(memoryNotes.kind, kind),
        scope === null
          ? isNull(memoryNotes.scope)
          : eq(memoryNotes.scope, scope),
      ),
    )
    .limit(1)
  if (existing) {
    if (!input.pinned || existing.pinned) return existing
    const [updated] = await getDb()
      .update(memoryNotes)
      .set({ pinned: true, updatedAt: Date.now() })
      .where(eq(memoryNotes.id, existing.id))
      .returning(NOTE_COLUMNS)
    return updated ?? { ...existing, pinned: true }
  }
  const now = Date.now()
  const [row] = await getDb()
    .insert(memoryNotes)
    .values({
      id: crypto.randomUUID(),
      text: input.text,
      kind,
      source: input.source ?? 'auto',
      conversationId: input.conversationId ?? null,
      pinned: input.pinned ?? false,
      scope,
      createdAt: now,
      updatedAt: now,
    })
    .returning(NOTE_COLUMNS)
  return row
}

async function updateNote(
  id: string,
  patch: UpdateMemoryNoteInput,
): Promise<MemoryNote | null> {
  assertNoSecrets(patch.text)
  const { scope, ...rest } = patch
  const [row] = await getDb()
    .update(memoryNotes)
    .set({
      ...rest,
      // A note whose text the user rewrote is theirs, not learned.
      ...(patch.text !== undefined && { source: 'explicit' }),
      ...(scope !== undefined && { scope: normalizeScope(scope) }),
      updatedAt: Date.now(),
    })
    .where(eq(memoryNotes.id, id))
    .returning(NOTE_COLUMNS)
  return row ?? null
}

async function deleteNote(id: string): Promise<boolean> {
  const deleted = await getDb()
    .delete(memoryNotes)
    .where(eq(memoryNotes.id, id))
    .returning({ id: memoryNotes.id })
  return deleted.length > 0
}

async function listSummaries(limit = 50): Promise<ConversationSummary[]> {
  return await getDb()
    .select(SUMMARY_COLUMNS)
    .from(conversationSummaries)
    .orderBy(desc(conversationSummaries.updatedAt))
    .limit(limit)
}

async function getSummary(
  conversationId: string,
): Promise<ConversationSummary | null> {
  const [row] = await getDb()
    .select(SUMMARY_COLUMNS)
    .from(conversationSummaries)
    .where(eq(conversationSummaries.conversationId, conversationId))
    .limit(1)
  return row ?? null
}

async function upsertSummary(
  input: UpsertSummaryInput,
): Promise<ConversationSummary> {
  const now = Date.now()
  const summary = redactSecrets(input.summary)
  const topics = (input.topics ?? []).map((topic) => redactSecrets(topic))
  const [row] = await getDb()
    .insert(conversationSummaries)
    .values({
      conversationId: input.conversationId,
      summary,
      topics,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: conversationSummaries.conversationId,
      set: { summary, topics, updatedAt: now },
    })
    .returning(SUMMARY_COLUMNS)
  return row
}

async function findSummaries(
  query: string,
  limit: number,
  excludeConversationId?: string,
): Promise<ConversationSummary[]> {
  const results: ConversationSummary[] = []
  const seen = new Set<string>()
  const match = buildFtsQuery(query)
  const exclude = excludeConversationId
    ? sql`AND s.conversation_id != ${excludeConversationId}`
    : sql``
  if (match) {
    const rows = await getDb().all<ConversationSummaryRow>(sql`
      SELECT
        s.conversation_id AS conversationId,
        s.summary AS summary,
        s.topics AS topics,
        s.created_at AS createdAt,
        s.updated_at AS updatedAt
      FROM conversation_summaries_fts f
      JOIN conversation_summaries s ON s.rowid = f.rowid
      WHERE conversation_summaries_fts MATCH ${match} ${exclude}
      ORDER BY bm25(conversation_summaries_fts)
      LIMIT ${limit}
    `)
    for (const row of rows) {
      const summary = toConversationSummary(row)
      seen.add(summary.conversationId)
      results.push(summary)
    }
  }

  const pieces = cjkSubstrings(query)
  if (results.length < limit && pieces.length) {
    const likes = sql.join(
      pieces.map((piece) => {
        const pattern = likePattern(piece)
        return sql`(s.summary LIKE ${pattern} ESCAPE '!' OR s.topics LIKE ${pattern} ESCAPE '!')`
      }),
      sql` OR `,
    )
    const rows = await getDb().all<ConversationSummaryRow>(sql`
      SELECT
        s.conversation_id AS conversationId,
        s.summary AS summary,
        s.topics AS topics,
        s.created_at AS createdAt,
        s.updated_at AS updatedAt
      FROM conversation_summaries s
      WHERE (${likes}) ${exclude}
      ORDER BY s.updated_at DESC
      LIMIT ${limit}
    `)
    for (const row of rows) {
      if (seen.has(row.conversationId)) continue
      seen.add(row.conversationId)
      results.push(toConversationSummary(row))
      if (results.length >= limit) break
    }
  }
  return results
}

async function listSiteRules(url: string): Promise<MemoryNote[]> {
  if (!(await getSettings()).notesEnabled) return []
  const hosts = hostCandidates(url)
  if (!hosts.length) return []
  const rows = await getDb()
    .select(NOTE_COLUMNS)
    .from(memoryNotes)
    .where(
      and(eq(memoryNotes.kind, 'site_rule'), inArray(memoryNotes.scope, hosts)),
    )
    .orderBy(desc(memoryNotes.pinned), desc(memoryNotes.updatedAt))
  return rows.filter(shownToAgent).slice(0, MAX_SITE_RULES)
}

async function retrieve(
  conversationId: string,
  query: string,
  options: MemoryRetrieveOptions = {},
): Promise<MemoryRetrieval> {
  const settings = await getSettings()
  const notes: MemoryNote[] = []
  let site: MemoryRetrieval['site']

  if (settings.notesEnabled) {
    const pinned = await getDb()
      .select(NOTE_COLUMNS)
      .from(memoryNotes)
      .where(
        and(eq(memoryNotes.pinned, true), ne(memoryNotes.kind, 'site_rule')),
      )
      .orderBy(desc(memoryNotes.updatedAt))
      .limit(MAX_PINNED_NOTES)
    notes.push(...pinned)

    // Over-fetch: site rules are filtered out below, and a page of them must
    // not crowd out the general notes this turn should see.
    const matched = await listNotes({
      query,
      limit: MAX_TURN_NOTES * 2,
      prefix: false,
    })
    const seen = new Set(notes.map((note) => note.id))
    for (const note of matched) {
      if (notes.length >= MAX_TURN_NOTES) break
      // A rule for another site is noise on this one, so site rules reach a
      // turn only through the domain match below, never by keyword.
      if (seen.has(note.id) || note.kind === 'site_rule') continue
      notes.push(note)
      seen.add(note.id)
    }

    const domain = displayHost(options.url)
    if (domain && options.url) {
      const rules = await listSiteRules(options.url)
      if (rules.length) site = { domain, rules, playbooks: [] }
    }
  }

  const summaries = settings.historyEnabled
    ? await findSummaries(query, MAX_TURN_SUMMARIES, conversationId)
    : []

  const activeDomain = displayHost(options.url) ?? undefined
  return {
    notes,
    summaries,
    ...(site && { site }),
    ...(activeDomain && { activeDomain }),
  }
}

async function markNotesUsed(ids: string[]): Promise<void> {
  if (!ids.length) return
  await getDb()
    .update(memoryNotes)
    .set({
      lastUsedAt: Date.now(),
      useCount: sql`${memoryNotes.useCount} + 1`,
    })
    .where(
      sql`${memoryNotes.id} IN (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})`,
    )
}

export const dbMemoryStore: MemoryStore = {
  getSettings,
  updateSettings,
  listNotes,
  getNote,
  addNote,
  updateNote,
  deleteNote,
  listSummaries,
  getSummary,
  upsertSummary,
  retrieve,
  listSiteRules,
  markNotesUsed,
}
