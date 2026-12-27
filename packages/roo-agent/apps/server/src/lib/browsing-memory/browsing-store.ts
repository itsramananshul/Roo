/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Persistence for browsing memory: the settings row and the page index.
 *
 * Search runs on the FTS5 table from migration 0020 (`browsing_pages_fts`),
 * ranked by bm25 with title and URL weighted above body text, and returns a
 * content snippet whose match ranges the panel can highlight. Retention is
 * enforced twice: `purgeExpired` deletes old rows, and every search also
 * filters by the retention cutoff, so an expired page is never returned even
 * if a purge has not run since it expired.
 */

import { count, eq, type SQL, sql } from 'drizzle-orm'
import { getDb, getDbHandle } from '../db'
import { browsingMemorySettings, browsingPages } from '../db/schema'
import { buildFtsQuery, cjkSubstrings } from '../memory/memory-store'
import {
  DEFAULT_EXCLUDED_DOMAINS,
  hostMatchesSuffix,
  normalizeDomainEntry,
  normalizeDomainList,
  toUrlHost,
} from './exclusions'

const SETTINGS_ID = 'default'
const DAY_MS = 86_400_000

export const DEFAULT_RETENTION_DAYS = 90
export const MIN_RETENTION_DAYS = 1
export const MAX_RETENTION_DAYS = 3650
/** Stored text per page; enough for a long article, bounded for the DB. */
export const MAX_PAGE_CONTENT_CHARS = 100_000
export const MAX_PAGE_TITLE_CHARS = 500
export const MAX_SEARCH_LIMIT = 50
/** Approximate words of context in a snippet (FTS5 snippet token count). */
const SNIPPET_TOKENS = 24
/** Most recent retained pages the substring fallback scans, to keep search bounded. */
const MAX_SUBSTRING_SCAN_ROWS = 1000
/** Control characters FTS5 wraps around matches; never present in page text after cleaning. */
const MATCH_OPEN = '\u0001'
const MATCH_CLOSE = '\u0002'

export interface BrowsingMemorySettings {
  enabled: boolean
  retentionDays: number
  excludedDomains: string[]
  pausedHosts: string[]
}

export interface BrowsingMemorySettingsPatch {
  enabled?: boolean
  retentionDays?: number
  excludedDomains?: string[]
  pausedHosts?: string[]
}

export interface BrowsingPageHit {
  id: string
  url: string
  host: string
  title: string
  /** Text around the best match, with an ellipsis where it was cut. */
  snippet: string
  /** Half-open [start, end) ranges inside `snippet` that matched. */
  highlights: Array<[number, number]>
  visitedAt: number
  visitCount: number
}

export interface BrowsingSearchOptions {
  query: string
  /** Only pages last visited at or after this epoch-ms instant. */
  since?: number
  /** Only pages on this host or its subdomains. */
  site?: string
  limit?: number
  now?: number
  /** Match the last word as a prefix; on for the search box, off for recall. */
  prefix?: boolean
}

export interface UpsertPageInput {
  url: string
  host: string
  title: string
  content: string
  visitedAt: number
}

export interface BrowsingMemoryStore {
  getSettings(): Promise<BrowsingMemorySettings>
  updateSettings(
    patch: BrowsingMemorySettingsPatch,
  ): Promise<BrowsingMemorySettings>
  upsertPage(input: UpsertPageInput): Promise<void>
  /** Records a revisit without re-reading the page. False when unknown. */
  touchVisit(url: string, visitedAt: number): Promise<boolean>
  search(options: BrowsingSearchOptions): Promise<BrowsingPageHit[]>
  countPages(): Promise<number>
  deletePage(id: string): Promise<boolean>
  deleteUrl(url: string): Promise<void>
  /** Deletes pages on any of these domain suffixes; returns how many. */
  deleteHosts(suffixes: readonly string[]): Promise<number>
  deleteAll(): Promise<number>
  purgeExpired(now?: number): Promise<number>
}

export const DEFAULT_BROWSING_MEMORY_SETTINGS: BrowsingMemorySettings = {
  // On until the user turns it off; a saved settings row always wins.
  enabled: true,
  retentionDays: DEFAULT_RETENTION_DAYS,
  excludedDomains: [...DEFAULT_EXCLUDED_DOMAINS],
  pausedHosts: [],
}

export function clampRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_RETENTION_DAYS
  return Math.min(
    MAX_RETENTION_DAYS,
    Math.max(MIN_RETENTION_DAYS, Math.round(days)),
  )
}

export function retentionCutoff(retentionDays: number, now: number): number {
  return now - clampRetentionDays(retentionDays) * DAY_MS
}

/**
 * Converts FTS5 snippet output (matches wrapped in \u0001/\u0002) into plain
 * text plus highlight ranges, the shape conversation search already uses.
 */
export function parseMarkedSnippet(marked: string): {
  snippet: string
  highlights: Array<[number, number]>
} {
  let snippet = ''
  const highlights: Array<[number, number]> = []
  let openAt: number | null = null
  // Collapsed first, so the ranges fit the text they are returned with.
  for (const char of marked.replace(/\s+/g, ' ').trim()) {
    if (char === MATCH_OPEN) {
      openAt = snippet.length
    } else if (char === MATCH_CLOSE) {
      if (openAt !== null && snippet.length > openAt) {
        highlights.push([openAt, snippet.length])
      }
      openAt = null
    } else {
      snippet += char
    }
  }
  return { snippet, highlights }
}

/** Collapses whitespace runs and strips the control characters snippet markup relies on. */
export function cleanPageText(text: string, maxChars: number): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: page text must not carry the FTS match markers.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxChars)
  )
}

function rowToSettings(
  row: typeof browsingMemorySettings.$inferSelect,
): BrowsingMemorySettings {
  return {
    enabled: row.enabled,
    retentionDays: clampRetentionDays(row.retentionDays),
    excludedDomains: Array.isArray(row.excludedDomains)
      ? row.excludedDomains
      : [],
    pausedHosts: Array.isArray(row.pausedHosts) ? row.pausedHosts : [],
  }
}

async function getSettings(): Promise<BrowsingMemorySettings> {
  const [row] = await getDb()
    .select()
    .from(browsingMemorySettings)
    .where(eq(browsingMemorySettings.id, SETTINGS_ID))
    .limit(1)
  return row
    ? rowToSettings(row)
    : {
        ...DEFAULT_BROWSING_MEMORY_SETTINGS,
        excludedDomains: [...DEFAULT_EXCLUDED_DOMAINS],
      }
}

async function updateSettings(
  patch: BrowsingMemorySettingsPatch,
): Promise<BrowsingMemorySettings> {
  const current = await getSettings()
  const next: BrowsingMemorySettings = {
    enabled: patch.enabled ?? current.enabled,
    retentionDays:
      patch.retentionDays !== undefined
        ? clampRetentionDays(patch.retentionDays)
        : current.retentionDays,
    excludedDomains: patch.excludedDomains
      ? normalizeDomainList(patch.excludedDomains)
      : current.excludedDomains,
    pausedHosts: patch.pausedHosts
      ? normalizeDomainList(patch.pausedHosts)
      : current.pausedHosts,
  }
  const now = Date.now()
  await getDb()
    .insert(browsingMemorySettings)
    .values({ id: SETTINGS_ID, ...next, updatedAt: now })
    .onConflictDoUpdate({
      target: browsingMemorySettings.id,
      set: { ...next, updatedAt: now },
    })
  return next
}

async function upsertPage(input: UpsertPageInput): Promise<void> {
  const now = Date.now()
  const title = cleanPageText(input.title, MAX_PAGE_TITLE_CHARS)
  const content = cleanPageText(input.content, MAX_PAGE_CONTENT_CHARS)
  await getDb()
    .insert(browsingPages)
    .values({
      id: crypto.randomUUID(),
      url: input.url,
      host: input.host,
      title,
      content,
      visitedAt: input.visitedAt,
      visitCount: 1,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: browsingPages.url,
      set: {
        host: input.host,
        title,
        content,
        visitedAt: input.visitedAt,
        visitCount: sql`${browsingPages.visitCount} + 1`,
        updatedAt: now,
      },
    })
}

async function touchVisit(url: string, visitedAt: number): Promise<boolean> {
  const result = await getDb()
    .update(browsingPages)
    .set({
      visitedAt,
      visitCount: sql`${browsingPages.visitCount} + 1`,
    })
    .where(eq(browsingPages.url, url))
    .returning({ id: browsingPages.id })
  return result.length > 0
}

interface SearchRow {
  id: string
  url: string
  host: string
  title: string
  marked: string | null
  visitedAt: number
  visitCount: number
}

async function search(
  options: BrowsingSearchOptions,
): Promise<BrowsingPageHit[]> {
  const now = options.now ?? Date.now()
  const limit = Math.min(Math.max(1, options.limit ?? 10), MAX_SEARCH_LIMIT)
  const settings = await getSettings()
  const since = Math.max(
    options.since ?? 0,
    retentionCutoff(settings.retentionDays, now),
  )
  const rawSite = options.site?.trim()
  const typedSite = rawSite ? normalizeDomainEntry(rawSite) : null
  const site = typedSite ? toUrlHost(typedSite) : null
  if (rawSite && (!typedSite || !site)) return []
  const siteFilter = site
    ? sql`AND (p.host = ${site} OR p.host LIKE ${`%.${site.replace(/[!%_]/g, '!$&')}`} ESCAPE '!')`
    : sql``
  const query = options.query
  const trimmed = query.trim()
  const match = buildFtsQuery(query, { prefixLast: options.prefix === true })
  const pieces = cjkSubstrings(query)
  if (trimmed && !match && pieces.length === 0) return []

  const rows: SearchRow[] =
    trimmed && match
      ? await getDb().all<SearchRow>(sql`
          SELECT
            p.id AS id,
            p.url AS url,
            p.host AS host,
            p.title AS title,
            snippet(browsing_pages_fts, 2, ${MATCH_OPEN}, ${MATCH_CLOSE}, '…', ${SNIPPET_TOKENS}) AS marked,
            p.visited_at AS visitedAt,
            p.visit_count AS visitCount
          FROM browsing_pages_fts f
          JOIN browsing_pages p ON p.rowid = f.rowid
          WHERE browsing_pages_fts MATCH ${match}
            AND p.visited_at >= ${since}
            ${siteFilter}
          ORDER BY bm25(browsing_pages_fts, 8.0, 3.0, 1.0), p.visited_at DESC
          LIMIT ${limit}
        `)
      : !trimmed
        ? // Empty query: the most recent pages in the window, so `since`/`site`
          // alone still answer.
          await getDb().all<SearchRow>(sql`
            SELECT
              p.id AS id,
              p.url AS url,
              p.host AS host,
              p.title AS title,
              substr(p.content, 1, 240) AS marked,
              p.visited_at AS visitedAt,
              p.visit_count AS visitCount
            FROM browsing_pages p
            WHERE p.visited_at >= ${since}
              ${siteFilter}
            ORDER BY p.visited_at DESC
            LIMIT ${limit}
          `)
        : []

  if (trimmed && pieces.length > 0 && rows.length < limit) {
    const seen = new Set(rows.map((row) => row.id))
    const extra = await searchPagesBySubstring(
      pieces,
      since,
      siteFilter,
      limit + seen.size,
    )
    for (const row of extra) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      rows.push(row)
      if (rows.length >= limit) break
    }
  }

  return rows.map((row) => {
    const { snippet, highlights } = parseMarkedSnippet(row.marked ?? '')
    return {
      id: row.id,
      url: row.url,
      host: row.host,
      title: row.title,
      snippet,
      highlights,
      visitedAt: row.visitedAt,
      visitCount: row.visitCount,
    }
  })
}

interface SubstringPageRow {
  id: string
  url: string
  host: string
  title: string
  content: string | null
  visitedAt: number
  visitCount: number
}

function escapeLike(term: string): string {
  return term.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Wraps substring matches in a short content window with snippet markers. */
function markSnippetMatches(content: string, regex: RegExp): string {
  regex.lastIndex = 0
  const first = regex.exec(content)
  if (!first) return content.slice(0, 240)
  const anchor = first.index
  const start = Math.max(0, anchor - 80)
  const end = Math.min(content.length, start + 240)
  const window = content.slice(start, end)
  regex.lastIndex = 0
  let marked = ''
  let last = 0
  for (const match of window.matchAll(regex)) {
    const at = match.index ?? 0
    marked += window.slice(last, at) + MATCH_OPEN + match[0] + MATCH_CLOSE
    last = at + match[0].length
  }
  marked += window.slice(last)
  return `${start > 0 ? '…' : ''}${marked}${end < content.length ? '…' : ''}`
}

async function searchPagesBySubstring(
  pieces: readonly string[],
  since: number,
  siteFilter: SQL,
  fetchLimit: number,
): Promise<SearchRow[]> {
  const patterns = pieces.map((piece) => `%${escapeLike(piece)}%`)
  const matches = sql.join(
    patterns.map(
      (pattern) =>
        sql`(p.title LIKE ${pattern} ESCAPE '!' OR p.url LIKE ${pattern} ESCAPE '!' OR p.content LIKE ${pattern} ESCAPE '!')`,
    ),
    sql` OR `,
  )
  const titleMatches = sql.join(
    patterns.map((pattern) => sql`p.title LIKE ${pattern} ESCAPE '!'`),
    sql` OR `,
  )
  const rows = await getDb().all<SubstringPageRow>(sql`
    SELECT
      p.id AS id,
      p.url AS url,
      p.host AS host,
      p.title AS title,
      p.content AS content,
      p.visited_at AS visitedAt,
      p.visit_count AS visitCount
    FROM (
      SELECT *
      FROM browsing_pages p
      WHERE p.visited_at >= ${since}
        ${siteFilter}
      ORDER BY p.visited_at DESC
      LIMIT ${MAX_SUBSTRING_SCAN_ROWS}
    ) p
    WHERE (${matches})
    ORDER BY
      (CASE WHEN (${titleMatches}) THEN 1 ELSE 0 END) DESC,
      p.visited_at DESC
    LIMIT ${fetchLimit}
  `)
  const regex = new RegExp(
    [...pieces]
      .sort((left, right) => right.length - left.length)
      .map(escapeRegExp)
      .join('|'),
    'giu',
  )
  return rows.map((row) => ({
    id: row.id,
    url: row.url,
    host: row.host,
    title: row.title,
    marked: markSnippetMatches(row.content ?? '', regex),
    visitedAt: row.visitedAt,
    visitCount: row.visitCount,
  }))
}

async function countPages(): Promise<number> {
  const [row] = await getDb().select({ n: count() }).from(browsingPages)
  return row?.n ?? 0
}

/** Rebuilds the FTS index and flushes deleted bytes out of the WAL. */
function scrubDeletedPages(vacuum = false): void {
  const sqlite = getDbHandle().sqlite
  sqlite.exec(
    "INSERT INTO browsing_pages_fts(browsing_pages_fts) VALUES ('optimize')",
  )
  sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  if (vacuum) {
    sqlite.exec('VACUUM')
    sqlite.exec(
      "INSERT INTO browsing_pages_fts(browsing_pages_fts) VALUES ('rebuild')",
    )
    sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }
}

async function deletePage(id: string): Promise<boolean> {
  const result = await getDb()
    .delete(browsingPages)
    .where(eq(browsingPages.id, id))
    .returning({ id: browsingPages.id })
  if (result.length > 0) scrubDeletedPages()
  return result.length > 0
}

async function deleteUrl(url: string): Promise<void> {
  const result = await getDb()
    .delete(browsingPages)
    .where(eq(browsingPages.url, url))
    .returning({ id: browsingPages.id })
  if (result.length > 0) scrubDeletedPages()
}

async function deleteHosts(suffixes: readonly string[]): Promise<number> {
  // Converted once here rather than again for every stored host.
  const names = suffixes.map(toUrlHost)
  if (names.length === 0) return 0
  const hosts = await getDb()
    .selectDistinct({ host: browsingPages.host })
    .from(browsingPages)
  const doomed = hosts
    .map((row) => row.host)
    .filter((host) => names.some((name) => hostMatchesSuffix(host, name)))
  let deleted = 0
  for (const host of doomed) {
    const result = await getDb()
      .delete(browsingPages)
      .where(eq(browsingPages.host, host))
      .returning({ id: browsingPages.id })
    deleted += result.length
  }
  if (deleted > 0) scrubDeletedPages()
  return deleted
}

/**
 * Deletes stored pages of sites on the never-remember list. Run at start,
 * because an older version may have saved pages that the list covers now.
 */
export async function forgetExcludedPages(): Promise<number> {
  return deleteHosts((await getSettings()).excludedDomains)
}

async function deleteAll(): Promise<number> {
  const result = await getDb()
    .delete(browsingPages)
    .returning({ id: browsingPages.id })
  if (result.length > 0) scrubDeletedPages(true)
  return result.length
}

export async function purgeExpired(now = Date.now()): Promise<number> {
  const settings = await getSettings()
  const cutoff = retentionCutoff(settings.retentionDays, now)
  const result = await getDb()
    .delete(browsingPages)
    .where(sql`${browsingPages.visitedAt} < ${cutoff}`)
    .returning({ id: browsingPages.id })
  if (result.length > 0) scrubDeletedPages()
  return result.length
}

export const dbBrowsingMemoryStore: BrowsingMemoryStore = {
  getSettings,
  updateSettings,
  upsertPage,
  touchVisit,
  search,
  countPages,
  deletePage,
  deleteUrl,
  deleteHosts,
  deleteAll,
  purgeExpired,
}
