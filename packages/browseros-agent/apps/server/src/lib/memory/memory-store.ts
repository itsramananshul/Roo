/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { desc, eq, sql } from 'drizzle-orm'
import { getDb } from '../db'
import {
  type ConversationSummaryRow,
  conversationSummaries,
  type MemoryNoteRow,
  memoryNotes,
  memorySettings,
} from '../db/schema'

export type MemoryNoteKind = 'fact' | 'preference' | 'project' | 'instruction'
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
}

export interface UpdateMemoryNoteInput {
  text?: string
  kind?: MemoryNoteKind
  pinned?: boolean
}

export interface UpsertSummaryInput {
  conversationId: string
  summary: string
  topics?: string[]
}

export interface MemoryRetrieval {
  notes: MemoryNote[]
  summaries: ConversationSummary[]
}

export interface MemoryStore {
  getSettings(): Promise<MemorySettings>
  updateSettings(patch: Partial<MemorySettings>): Promise<MemorySettings>
  listNotes(options?: { query?: string; limit?: number }): Promise<MemoryNote[]>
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
   * best keyword matches, with each preference switch applied.
   */
  retrieve(conversationId: string, query: string): Promise<MemoryRetrieval>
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
export function buildFtsQuery(text: string): string | null {
  const tokens = text
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((token) => token.length > 1 && !STOP_WORDS.has(token))
  if (!tokens?.length) return null

  const unique = [...new Set(tokens)].slice(0, MAX_FTS_TERMS)
  return unique.map((token) => `"${token.replaceAll('"', '""')}"`).join(' OR ')
}

const DEFAULT_SETTINGS: MemorySettings = {
  notesEnabled: true,
  historyEnabled: true,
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
  options: { query?: string; limit?: number } = {},
): Promise<MemoryNote[]> {
  const limit = options.limit ?? 200
  if (options.query !== undefined) {
    const match = buildFtsQuery(options.query)
    // A search with no indexable terms matches nothing; falling back to the
    // unfiltered list would make a nonsense query look like "show everything".
    if (!match) return []
    return await findNotes(match, limit)
  }

  return await getDb()
    .select(NOTE_COLUMNS)
    .from(memoryNotes)
    .orderBy(desc(memoryNotes.updatedAt))
    .limit(limit)
}

async function findNotes(match: string, limit: number): Promise<MemoryNote[]> {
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
      n.pinned AS pinned
    FROM memory_notes_fts f
    JOIN memory_notes n ON n.rowid = f.rowid
    WHERE memory_notes_fts MATCH ${match}
    ORDER BY bm25(memory_notes_fts)
    LIMIT ${limit}
  `)
  // Raw rows carry the integer 0/1 that SQLite stores for the boolean column.
  return rows.map((row) => ({ ...row, pinned: Boolean(row.pinned) }))
}

async function getNote(id: string): Promise<MemoryNote | null> {
  const [row] = await getDb()
    .select(NOTE_COLUMNS)
    .from(memoryNotes)
    .where(eq(memoryNotes.id, id))
    .limit(1)
  return row ?? null
}

async function addNote(input: AddMemoryNoteInput): Promise<MemoryNote> {
  const now = Date.now()
  const [row] = await getDb()
    .insert(memoryNotes)
    .values({
      id: crypto.randomUUID(),
      text: input.text,
      kind: input.kind ?? 'fact',
      source: input.source ?? 'auto',
      conversationId: input.conversationId ?? null,
      pinned: input.pinned ?? false,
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
  const [row] = await getDb()
    .update(memoryNotes)
    .set({ ...patch, updatedAt: Date.now() })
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
  const [row] = await getDb()
    .insert(conversationSummaries)
    .values({
      conversationId: input.conversationId,
      summary: input.summary,
      topics: input.topics ?? [],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: conversationSummaries.conversationId,
      set: {
        summary: input.summary,
        topics: input.topics ?? [],
        updatedAt: now,
      },
    })
    .returning(SUMMARY_COLUMNS)
  return row
}

async function findSummaries(
  query: string,
  limit: number,
): Promise<ConversationSummary[]> {
  const match = buildFtsQuery(query)
  if (!match) return []
  const rows = await getDb().all<ConversationSummaryRow>(sql`
    SELECT
      s.conversation_id AS conversationId,
      s.summary AS summary,
      s.topics AS topics,
      s.created_at AS createdAt,
      s.updated_at AS updatedAt
    FROM conversation_summaries_fts f
    JOIN conversation_summaries s ON s.rowid = f.rowid
    WHERE conversation_summaries_fts MATCH ${match}
    ORDER BY bm25(conversation_summaries_fts)
    LIMIT ${limit}
  `)
  return rows.map((row) => ({
    ...row,
    // The column is JSON text at rest; raw reads bypass Drizzle's mapping.
    topics:
      typeof row.topics === 'string' ? JSON.parse(row.topics) : row.topics,
  }))
}

async function retrieve(
  _conversationId: string,
  query: string,
): Promise<MemoryRetrieval> {
  const settings = await getSettings()
  const notes: MemoryNote[] = []

  if (settings.notesEnabled) {
    const pinned = await getDb()
      .select(NOTE_COLUMNS)
      .from(memoryNotes)
      .where(eq(memoryNotes.pinned, true))
      .orderBy(desc(memoryNotes.updatedAt))
      .limit(MAX_PINNED_NOTES)
    notes.push(...pinned)

    const matched = await listNotes({ query, limit: MAX_TURN_NOTES })
    const seen = new Set(notes.map((note) => note.id))
    for (const note of matched) {
      if (notes.length >= MAX_TURN_NOTES) break
      if (seen.has(note.id)) continue
      notes.push(note)
      seen.add(note.id)
    }
  }

  const summaries = settings.historyEnabled
    ? await findSummaries(query, MAX_TURN_SUMMARIES)
    : []

  return { notes, summaries }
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
  markNotesUsed,
}
