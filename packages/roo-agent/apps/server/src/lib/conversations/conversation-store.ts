/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { isUtf8 } from 'node:buffer'
import { dirname } from 'node:path'
import {
  type ChatAccessMode,
  ChatAccessModeSchema,
} from '@roo/shared/schemas/agent'
import type { UIMessage } from 'ai'
import { and, desc, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { GOAL_CONTINUE_MESSAGE } from '../../agent/goals'
import { partsOf } from '../../agent/message-validation'
import {
  historyOwner,
  withSavedBy,
} from '../../api/services/conversation-owners'
import { getDb, type RooDatabase } from '../db'
import { keepChatText } from '../db/damaged/kept-chat-text'
import { tellAboutChat } from '../db/damaged/notice'
import { parseStoredMessages } from '../db/damaged/stored-messages'
import {
  type ConversationRow,
  conversationSummaries,
  conversations,
} from '../db/schema'
import { logger } from '../logger'
import {
  type ConversationSearchHit,
  extractMessageText,
  matchesHistoryText,
  matchesUserHistorySearch,
  searchConversationMessages,
  searchPrefilter,
  tokenizeSearchQuery,
  truncateText,
} from './conversation-search'

export type ConversationTargetType = 'browseros' | 'claude' | 'codex' | 'custom'

/** Row metadata without the message blob, for cheap history listing. */
export interface ConversationSummary {
  id: string
  lastUserMessage?: string
  origin?: string
  targetType: ConversationTargetType
  agentId?: string
  /** The LLM provider this conversation is pinned to, when it names one. */
  providerId?: string
  /** The model this conversation is pinned to, when it names one. */
  modelId?: string
  /** When the free-form pin was set; null until someone pins the conversation. */
  pinnedAt?: number
  /** The access mode picked for it; absent when none is saved or readable. */
  accessMode?: ChatAccessMode
  /** The conversation this one was branched from, when it is a fork. */
  forkedFromConversationId?: string
  /** The last message copied from the source conversation into the fork. */
  forkedFromMessageId?: string
  lastMessagedAt: number
  createdAt: number
  updatedAt: number
}

export interface ConversationDetail extends ConversationSummary {
  messages: UIMessage[]
}

export interface SaveConversationInput {
  id: string
  messages: UIMessage[]
  /**
   * Ids of saved messages that `messages` leaves out on purpose. Any other
   * saved message that is missing there stays in the chat.
   */
  removes?: readonly string[]
  targetType: ConversationTargetType
  origin?: string
  agentId?: string
  providerId?: string
  modelId?: string
  /** Keeps the stored mode when omitted. */
  accessMode?: ChatAccessMode
  /** Preserve an original timestamp when importing legacy conversations. */
  lastMessagedAt?: number
}

export interface ConversationStore {
  list(): Promise<ConversationSummary[]>
  get(id: string): Promise<ConversationDetail | null>
  /**
   * Saves a chat, and never drops a saved message that the caller did not name
   * in `removes`: a caller that lacks one may just have failed to read it.
   */
  save(input: SaveConversationInput): Promise<ConversationSummary>
  /**
   * Insert only when the conversation is absent; returns null if a row already
   * exists. Used for legacy import so a newer server row is never overwritten.
   */
  insertIfAbsent(
    input: SaveConversationInput,
  ): Promise<ConversationSummary | null>
  /**
   * Pins the conversation to the target an agent/model picker chose, or clears
   * the pin when given null. Returns null when the conversation is unknown.
   */
  pin(
    id: string,
    target: PinConversationTarget | null,
  ): Promise<ConversationSummary | null>
  /**
   * The conversation's access mode without its messages: null when it has
   * none, undefined when the conversation is unknown.
   */
  getAccessMode(id: string): Promise<ChatAccessMode | null | undefined>
  /** Saves the access mode. False when the conversation is unknown. */
  setAccessMode(id: string, accessMode: ChatAccessMode): Promise<boolean>
  delete(id: string): Promise<boolean>
  /** Whether a branch of the chat still names files in its scratch folder. */
  isNamedByBranch(id: string): Promise<boolean>
  /**
   * Copies a prefix of a conversation into a new one that records where it
   * came from. The source row is never modified.
   */
  fork(input: ForkConversationInput): Promise<ForkConversationResult>
  /** Text search over stored messages, best hits first. */
  search(query: string, limit: number): Promise<ConversationSearchHit[]>
  /** Summaries whose title or one of the user's own messages matches. */
  searchHistory(query: string): Promise<ConversationSummary[]>
}

export interface ForkConversationInput {
  sourceId: string
  messageId: string
  /**
   * `through` keeps the messages up to and including `messageId` (branch from
   * here); `before` stops just ahead of it (edit-and-resend of that message).
   */
  mode: 'through' | 'before'
  /** Id for the new conversation; generated when omitted. */
  newId?: string
  /**
   * Fallback anchor for a message the client knows by a different id. A live
   * panel holds client-generated ids for messages the server stored under its
   * own, so the anchor is re-found by role and text, nearest to the same
   * position among that role's messages. Only an exact text match counts:
   * branching at the wrong place is worse than refusing.
   */
  hint?: ForkAnchorHint
}

export interface ForkAnchorHint {
  role: 'user' | 'assistant'
  /** The normalized text, or only its beginning when `length` is given. */
  text: string
  /** Zero-based position among the client's messages of the same role. */
  occurrence: number
  /**
   * Full normalized length of a long message whose `text` is a prefix. The
   * match then needs that prefix and exactly this length.
   */
  length?: number
}

export type ForkConversationResult =
  | { ok: true; conversation: ConversationDetail }
  | { ok: false; reason: 'source_not_found' | 'message_not_found' }

export type { ConversationSearchHit } from './conversation-search'

/** The provider/model pair a conversation can be pinned to. */
export interface PinConversationTarget {
  providerId?: string
  modelId?: string
}

const SUMMARY_COLUMNS = {
  id: conversations.id,
  lastUserMessage: conversations.lastUserMessage,
  origin: conversations.origin,
  targetType: conversations.targetType,
  agentId: conversations.agentId,
  providerId: conversations.providerId,
  modelId: conversations.modelId,
  pinnedAt: conversations.pinnedAt,
  accessMode: conversations.accessMode,
  forkedFromConversationId: conversations.forkedFromConversationId,
  forkedFromMessageId: conversations.forkedFromMessageId,
  lastMessagedAt: conversations.lastMessagedAt,
  createdAt: conversations.createdAt,
  updatedAt: conversations.updatedAt,
} as const

const MAX_SNIPPET_CHARS = 200
/** Chats read per query while searching, with a turn for other work after each. */
const SEARCH_BATCH_ROWS = 16

export class DbConversationStore implements ConversationStore {
  private readonly injectedDb?: RooDatabase
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(options: { db?: RooDatabase } = {}) {
    this.injectedDb = options.db
  }

  // Resolve the shared handle lazily: routes (and this store) are constructed at
  // registration time, which can precede initializeDb().
  private get db(): RooDatabase {
    return this.injectedDb ?? getDb()
  }

  async list(): Promise<ConversationSummary[]> {
    return (
      this.db
        .select(SUMMARY_COLUMNS)
        .from(conversations)
        // An empty fork stays hidden until its first turn is saved; a failed
        // edit or replay must not leave an Untitled conversation behind.
        .where(sql`${conversations.messages} <> ${'[]'}`)
        .orderBy(desc(conversations.lastMessagedAt))
        .all()
        .map(toSummary)
    )
  }

  async get(id: string): Promise<ConversationDetail | null> {
    const stored = this.read(id)
    if (!stored) return null
    // Told when it is opened, not only when Roo first saves over it.
    this.tryToKeepDamagedText(stored)
    return toDetail(stored.row)
  }

  async save(input: SaveConversationInput): Promise<ConversationSummary> {
    return this.withWriteLock(async () => this.upsert(input))
  }

  async insertIfAbsent(
    input: SaveConversationInput,
  ): Promise<ConversationSummary | null> {
    return this.withWriteLock(async () => {
      const existing = this.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, input.id))
        .get()
      if (existing) return null
      return this.upsert(input)
    })
  }

  async delete(id: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const existing = this.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, id))
        .get()
      if (!existing) return false
      this.db.transaction((tx) => {
        tx.delete(conversations).where(eq(conversations.id, id)).run()
        // Memory settings promise that a deleted chat is no longer recalled.
        tx.delete(conversationSummaries)
          .where(eq(conversationSummaries.conversationId, id))
          .run()
      })
      logger.info('Conversation deleted', { conversationId: id })
      return true
    })
  }

  async isNamedByBranch(id: string): Promise<boolean> {
    // Paths are copied with the messages, also into a branch of a branch.
    const branch = this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          ne(conversations.id, id),
          isNotNull(conversations.forkedFromConversationId),
          sql`instr(${conversations.messages}, ${id}) > 0`,
        ),
      )
      .limit(1)
      .get()
    return branch !== undefined
  }

  async pin(
    id: string,
    target: PinConversationTarget | null,
  ): Promise<ConversationSummary | null> {
    return this.withWriteLock(async () => {
      const existing =
        this.db
          .select(SUMMARY_COLUMNS)
          .from(conversations)
          .where(eq(conversations.id, id))
          .get() ?? null
      if (!existing) return null
      // The panel pins only models of agents. Picked while a provider chat is
      // open, such a model (or "Agent default") says nothing about that chat.
      if (
        existing.targetType === 'browseros' &&
        !target?.providerId &&
        (target || !isUserPin(existing))
      ) {
        return toSummary(existing)
      }
      const now = Date.now()
      const pinnedAt = -now
      const next: SummaryFields = {
        ...existing,
        providerId: target?.providerId ?? null,
        modelId: target?.modelId ?? null,
        // A negative time marks a pin chosen after this version; older rows
        // stored a positive time on every save, which is not a user pin.
        pinnedAt,
        updatedAt: now,
      }
      this.db
        .update(conversations)
        .set({
          providerId: next.providerId,
          modelId: next.modelId,
          pinnedAt: next.pinnedAt,
          updatedAt: next.updatedAt,
        })
        .where(eq(conversations.id, id))
        .run()
      return toSummary(next)
    })
  }

  async getAccessMode(id: string): Promise<ChatAccessMode | null | undefined> {
    const row = this.db
      .select({ accessMode: conversations.accessMode })
      .from(conversations)
      .where(eq(conversations.id, id))
      .get()
    return row && (toAccessMode(row.accessMode) ?? null)
  }

  async setAccessMode(
    id: string,
    accessMode: ChatAccessMode,
  ): Promise<boolean> {
    return this.withWriteLock(async () => {
      const updated = this.db
        .update(conversations)
        .set({ accessMode })
        .where(eq(conversations.id, id))
        .returning({ id: conversations.id })
        .all()
      return updated.length > 0
    })
  }

  async fork(input: ForkConversationInput): Promise<ForkConversationResult> {
    return this.withWriteLock(async () => {
      const stored = this.read(input.sourceId)
      if (!stored) return { ok: false, reason: 'source_not_found' } as const
      this.tryToKeepDamagedText(stored)
      const source = stored.row
      const sourceMessages = withMessageIds(source.messages)
      const anchor = resolveForkAnchor(
        sourceMessages,
        input.messageId,
        input.hint,
      )
      if (!anchor) return { ok: false, reason: 'message_not_found' } as const
      const messages = sliceForFork(sourceMessages, anchor, input.mode)
      if (!messages) return { ok: false, reason: 'message_not_found' } as const

      const now = Date.now()
      const row: ConversationRow = {
        id: input.newId ?? crypto.randomUUID(),
        messages,
        lastUserMessage: extractLastUserText(messages) ?? null,
        origin: source.origin,
        targetType: source.targetType,
        agentId: source.agentId,
        // The fork resumes on the same agent/model as its source.
        providerId: source.providerId,
        modelId: source.modelId,
        pinnedAt: source.pinnedAt,
        accessMode: source.accessMode,
        forkedFromConversationId: source.id,
        forkedFromMessageId: anchor,
        lastMessagedAt: now,
        createdAt: now,
        updatedAt: now,
      }
      this.db.insert(conversations).values(row).run()
      logger.info('Conversation forked', {
        conversationId: row.id,
        sourceId: source.id,
        messageCount: messages.length,
      })
      return { ok: true, conversation: toDetail(row) } as const
    })
  }

  async search(query: string, limit: number): Promise<ConversationSearchHit[]> {
    const terms = tokenizeSearchQuery(query)
    if (terms.length === 0 || limit <= 0) return []
    // A coarse pre-filter over the stored JSON (it also matches keys and tool
    // payloads); real matching happens on extracted message text below.
    const mayMatch = searchPrefilter(terms)
    const hits: ConversationSearchHit[] = []
    let cursor = 0
    // Read a few chats at a time and let other work run between them, so a
    // large history never blocks the server while it is searched.
    while (true) {
      const batch = this.db
        .select({ rowid: sql<number>`rowid` })
        .from(conversations)
        .where(sql`rowid > ${cursor}`)
        .orderBy(sql`rowid`)
        .limit(SEARCH_BATCH_ROWS)
        .all()
      const first = batch[0]
      const last = batch[batch.length - 1]
      if (!first || !last) break
      cursor = last.rowid
      const rows = this.db
        .select({
          id: conversations.id,
          raw: sql<string>`${conversations.messages}`,
          updatedAt: conversations.updatedAt,
          lastMessagedAt: conversations.lastMessagedAt,
        })
        .from(conversations)
        .where(sql`rowid >= ${first.rowid} AND rowid <= ${last.rowid}`)
        .orderBy(sql`rowid`)
        .all()
      for (const row of rows) {
        if (!mayMatch.test(row.raw)) continue
        try {
          const { messages } = parseStoredMessages(row.raw)
          hits.push(
            ...searchConversationMessages(
              [
                {
                  id: row.id,
                  messages: withMessageIds(messages),
                  updatedAt: row.updatedAt,
                  lastMessagedAt: row.lastMessagedAt,
                },
              ],
              query,
              limit,
            ),
          )
        } catch {
          // One damaged chat must not hide the matches in all the others.
          logger.warn('Skipped an unreadable conversation in search', {
            conversationId: row.id,
          })
        }
      }
      await Bun.sleep(0)
    }
    return hits
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.lastMessagedAt - left.lastMessagedAt,
      )
      .slice(0, limit)
  }

  async searchHistory(query: string): Promise<ConversationSummary[]> {
    if (!query.trim()) return this.list()
    // One pattern per word: a chat that lacks any of them need not be read.
    const wordFilters = tokenizeSearchQuery(query).map((term) =>
      searchPrefilter([term]),
    )
    const matches: ConversationSummary[] = []
    let cursor = 0
    while (true) {
      const batch = this.db
        .select({ rowid: sql<number>`rowid` })
        .from(conversations)
        .where(sql`rowid > ${cursor}`)
        .orderBy(sql`rowid`)
        .limit(SEARCH_BATCH_ROWS)
        .all()
      const first = batch[0]
      const last = batch[batch.length - 1]
      if (!first || !last) break
      cursor = last.rowid
      const rows = this.db
        .select({
          ...SUMMARY_COLUMNS,
          text: sql<string>`${conversations.messages}`,
        })
        .from(conversations)
        .where(sql`rowid >= ${first.rowid} AND rowid <= ${last.rowid}`)
        .orderBy(sql`rowid`)
        .all()
      for (const { text, ...row } of rows) {
        // An empty fork is not listed either.
        if (text === '[]') continue
        // The text a chat is listed under counts even if the rest of it is
        // damaged, and spares reading the whole chat.
        if (matchesHistoryText(row.lastUserMessage ?? '', query)) {
          matches.push(toSummary(row))
          continue
        }
        if (!wordFilters.every((filter) => filter.test(text))) continue
        try {
          const { messages } = parseStoredMessages(text)
          if (messages.length === 0) continue
          const conversation = {
            id: row.id,
            messages: withMessageIds(messages),
            updatedAt: row.updatedAt,
            lastMessagedAt: row.lastMessagedAt,
          }
          if (!matchesUserHistorySearch(conversation, query)) continue
          matches.push(toSummary(row))
        } catch {
          logger.warn('Skipped an unreadable conversation in history search', {
            conversationId: row.id,
          })
        }
      }
      await Bun.sleep(0)
    }
    return matches.sort(
      (a, b) => b.lastMessagedAt - a.lastMessagedAt || a.id.localeCompare(b.id),
    )
  }

  private read(id: string): StoredConversation | null {
    const found = this.db
      .select({
        ...SUMMARY_COLUMNS,
        text: sql<string>`${conversations.messages}`,
      })
      .from(conversations)
      .where(eq(conversations.id, id))
      .get()
    if (!found) return null
    const { text, ...summary } = found
    const target = cleanTarget(summary)
    const { messages, isBroken } = parseStoredMessages(text)
    return {
      row: { ...summary, ...target, messages },
      isBroken,
      // Where bytes were no text any more, SQLite's answer has this character.
      mayBeDamaged: isBroken || text.includes('\uFFFD'),
    }
  }

  /**
   * Keeps the stored text of a damaged chat, once, and tells the user when
   * messages are missing. Throws when that fails: whoever is about to write
   * over the text must not do it then.
   */
  private keepDamagedText({ row, isBroken, mayBeDamaged }: StoredConversation) {
    if (!mayBeDamaged) return
    const bytes = this.db
      .select({
        bytes: sql<Uint8Array>`CAST(${conversations.messages} AS BLOB)`,
      })
      .from(conversations)
      .where(eq(conversations.id, row.id))
      .get()?.bytes
    if (!bytes || (!isBroken && isUtf8(bytes))) return
    const dbPath = this.db.$client.filename
    const kept = keepChatText(dbPath, bytes)
    if (!kept || !isBroken) return
    try {
      tellAboutChat(dirname(dbPath), kept)
    } catch (error) {
      logger.warn('Could not leave a message about a damaged chat', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** For when nothing is about to be written over the text. */
  private tryToKeepDamagedText(stored: StoredConversation): void {
    try {
      this.keepDamagedText(stored)
    } catch (error) {
      logger.warn('Could not keep the text of a damaged chat', {
        conversationId: stored.row.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private upsert(input: SaveConversationInput): ConversationSummary {
    const now = Date.now()
    const stored = this.read(input.id)
    if (stored) this.keepDamagedText(stored)
    const existing = stored?.row
    const messages = existing
      ? withUnnamedMessages(existing, input)
      : input.messages
    const sameTarget =
      existing !== undefined &&
      existing.targetType === input.targetType &&
      (existing.agentId ?? null) === (input.agentId ?? null)
    // A row moved before the owner rule kept its old provider pin; an agent
    // chat must not carry the provider's id or model either.
    const legacyInputPin =
      input.targetType !== 'browseros' && input.providerId != null
    const legacyStoredPin =
      input.targetType !== 'browseros' && existing?.providerId != null
    const keepPin = sameTarget && !legacyStoredPin
    // A pin chosen after the turn started (even Agent default) wins over the
    // turn's own stale target when it checkpoints again. Older rows carry a
    // positive time from ordinary saves, so only the negative marker counts.
    const preservePin = keepPin && isUserPin(existing) && !legacyInputPin
    // A turn carries the target it ran on, but not necessarily a pin; keep
    // the stored pin only when the target did not change.
    const providerId = preservePin
      ? existing.providerId
      : input.targetType === 'browseros'
        ? (input.providerId ??
          (sameTarget ? existing?.providerId : null) ??
          null)
        : null
    const modelId = preservePin
      ? existing.modelId
      : legacyInputPin
        ? null
        : (input.modelId ?? (keepPin ? existing?.modelId : null) ?? null)
    const row: ConversationRow = {
      id: input.id,
      messages,
      lastUserMessage: extractLastUserText(messages) ?? null,
      origin: input.origin ?? null,
      targetType: input.targetType,
      agentId: input.agentId ?? null,
      providerId,
      modelId,
      pinnedAt: preservePin ? existing.pinnedAt : null,
      accessMode: input.accessMode ?? existing?.accessMode ?? null,
      // Lineage is set once at fork time; ordinary saves never change it, which
      // is also why it is absent from the conflict update below.
      forkedFromConversationId: existing?.forkedFromConversationId ?? null,
      forkedFromMessageId: existing?.forkedFromMessageId ?? null,
      lastMessagedAt: input.lastMessagedAt ?? now,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    this.db
      .insert(conversations)
      .values(row)
      .onConflictDoUpdate({
        target: conversations.id,
        set: {
          messages: row.messages,
          lastUserMessage: row.lastUserMessage,
          origin: row.origin,
          targetType: row.targetType,
          agentId: row.agentId,
          providerId: row.providerId,
          modelId: row.modelId,
          pinnedAt: row.pinnedAt,
          accessMode: row.accessMode,
          lastMessagedAt: row.lastMessagedAt,
          updatedAt: row.updatedAt,
        },
      })
      .run()
    return toSummary(row)
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(fn, fn)
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

interface StoredConversation {
  row: ConversationRow
  /** Some messages are missing in `row`, because the stored text is broken. */
  isBroken: boolean
  /** The text may not be what Roo once wrote; only its bytes can tell. */
  mayBeDamaged: boolean
}

type SummaryFields = Omit<ConversationRow, 'messages'>

/**
 * Drops browser provider/model fields on an agent row (older versions copied
 * them across when a chat moved to an ACP agent) and ignores a stale
 * provider/model pair on a row whose target is not browseros.
 */
function cleanTarget(
  row: Pick<SummaryFields, 'targetType' | 'providerId' | 'modelId'>,
): { providerId: string | null; modelId: string | null } {
  if (row.targetType === 'browseros') {
    return { providerId: row.providerId, modelId: row.modelId }
  }
  return {
    providerId: null,
    modelId: row.providerId === null ? row.modelId : null,
  }
}

/**
 * Whether the user pinned this target: such a pin has a negative time. A
 * provider chat runs on a provider, so a pin without one is not its own.
 */
function isUserPin<
  T extends Pick<SummaryFields, 'targetType' | 'providerId' | 'pinnedAt'>,
>(row: T): row is T & { pinnedAt: number } {
  if (row.targetType === 'browseros' && row.providerId === null) return false
  return row.pinnedAt !== null && row.pinnedAt < 0
}

function toSummary(row: SummaryFields): ConversationSummary {
  const target = cleanTarget(row)
  return {
    id: row.id,
    lastUserMessage: row.lastUserMessage ?? undefined,
    origin: row.origin ?? undefined,
    targetType: row.targetType,
    agentId: row.agentId ?? undefined,
    providerId: target.providerId ?? undefined,
    modelId: target.modelId ?? undefined,
    pinnedAt:
      target.providerId || target.modelId
        ? isUserPin(row)
          ? -row.pinnedAt
          : undefined
        : undefined,
    accessMode: toAccessMode(row.accessMode),
    forkedFromConversationId: row.forkedFromConversationId ?? undefined,
    forkedFromMessageId: row.forkedFromMessageId ?? undefined,
    lastMessagedAt: row.lastMessagedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** A damaged value reads as "none saved", never as a mode. */
function toAccessMode(value: string | null): ChatAccessMode | undefined {
  return ChatAccessModeSchema.safeParse(value).data
}

function toDetail(row: ConversationRow): ConversationDetail {
  return { ...toSummary(row), messages: withMessageIds(row.messages) }
}

/**
 * Model provider replies used to be saved with an empty id, so nothing could
 * point at one of them. A name from the position is the same on every read.
 */
function withMessageIds(messages: UIMessage[]): UIMessage[] {
  return messages.map((message, index) =>
    message.id ? message : { ...message, id: `saved-${index}` },
  )
}

/**
 * The messages to save, plus each saved one that they lack and that was not
 * named as removed, right behind the message it followed.
 */
function withUnnamedMessages(
  existing: ConversationRow,
  input: SaveConversationInput,
): UIMessage[] {
  const isKnown = new Set([
    ...input.messages.map((message) => message.id),
    ...(input.removes ?? []),
  ])
  const stored = {
    messages: withMessageIds(existing.messages),
    targetType: existing.targetType,
    agentId: existing.agentId ?? undefined,
  }
  if (stored.messages.every(({ id }) => isKnown.has(id))) return input.messages
  logger.warn('Kept saved messages that a save left out', {
    conversationId: input.id,
  })
  const changesOwner =
    historyOwner(stored.targetType, stored.agentId) !==
    historyOwner(input.targetType, input.agentId)
  const messages = [...input.messages]
  let next = 0
  for (const message of changesOwner ? withSavedBy(stored) : stored.messages) {
    if (isKnown.has(message.id)) {
      const index = messages.findIndex(({ id }) => id === message.id)
      if (index >= 0) next = index + 1
    } else {
      messages.splice(next, 0, message)
      next += 1
    }
  }
  return messages
}

function isInternalNote(message: UIMessage): boolean {
  const metadata = message.metadata as
    | {
        runResumed?: unknown
        turnContinued?: unknown
        accessModeChanged?: unknown
        goalContinued?: unknown
      }
    | undefined
  return (
    metadata?.runResumed === true ||
    metadata?.turnContinued === true ||
    metadata?.accessModeChanged === true ||
    metadata?.goalContinued === true
  )
}

function extractLastUserText(messages: UIMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'user') continue
    // Notes the server wrote to resume a run after a restart or continue one
    // after a provider error are not what the user said; a resume note may
    // carry the request that never reached the history.
    if (isInternalNote(message)) {
      const request = (message.metadata as { request?: unknown }).request
      if (typeof request === 'string' && request.trim()) {
        return truncateText(request.trim(), MAX_SNIPPET_CHARS)
      }
      continue
    }
    const raw = partsOf(message)
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join(' ')
      .trim()
    const text = raw.endsWith(GOAL_CONTINUE_MESSAGE)
      ? raw.slice(0, -GOAL_CONTINUE_MESSAGE.length).trim()
      : raw
    if (text) return truncateText(text, MAX_SNIPPET_CHARS)
  }
  return undefined
}

/**
 * The message prefix a fork keeps, or null when the anchor is not in the
 * conversation. Messages are copied by value (the JSON column round-trips), so
 * the fork and its source never share mutable state.
 */
export function sliceForFork(
  messages: UIMessage[],
  messageId: string,
  mode: ForkConversationInput['mode'],
): UIMessage[] | null {
  const index = messages.findIndex((message) => message.id === messageId)
  if (index < 0) return null
  return messages.slice(0, mode === 'through' ? index + 1 : index)
}

/**
 * The stored id of the message a fork is anchored on: the id itself when the
 * store knows it (for a reply, see lastReplyShown), otherwise the same-role
 * message with identical text closest to the hinted position. Null when
 * neither finds it.
 */
export function resolveForkAnchor(
  messages: UIMessage[],
  messageId: string,
  hint?: ForkAnchorHint,
): string | null {
  const index = messages.findIndex((message) => message.id === messageId)
  // A long message arrives as a prefix plus its full length; the prefix is
  // compared as sent (normalizing could drop a space cut at its end).
  const wanted =
    hint?.length === undefined
      ? hint?.text.replace(/\s+/g, ' ').trim()
      : hint.text
  if (index >= 0) {
    return hint?.role === 'assistant' &&
      messages[index].role === 'assistant' &&
      wanted?.trim()
      ? lastReplyShown(messages, index, wanted, hint.length ?? wanted.length)
      : messageId
  }
  if (!hint || !wanted?.trim()) return null
  const matches = (text: string) =>
    hint.length === undefined
      ? text === wanted
      : text.length === hint.length && text.startsWith(wanted)
  let best: { id: string; distance: number } | null = null
  let occurrence = -1
  for (const message of messages) {
    if (message.role !== hint.role) continue
    occurrence += 1
    if (!matches(extractMessageText(message))) continue
    const distance = Math.abs(occurrence - hint.occurrence)
    if (!best || distance < best.distance) best = { id: message.id, distance }
  }
  return best?.id ?? null
}

/**
 * A run of several turns (a goal, a queued instruction, a reply continued
 * after a provider error) is saved as several replies, but a live panel shows
 * it as one, under the id of the first. This finds the last of them: the one
 * at which the saved text covers the `length` characters the panel shows. A
 * stopped panel may show a little less than was saved. Null when the saved
 * text differs or is shorter, as while the run is still going.
 */
function lastReplyShown(
  messages: UIMessage[],
  first: number,
  shown: string,
  length: number,
): string | null {
  let saved = ''
  for (const message of messages.slice(first)) {
    if (message.role !== 'assistant') continue
    saved = `${saved} ${extractMessageText(message)}`.trim()
    const overlap = Math.min(saved.length, shown.length)
    if (saved.slice(0, overlap) !== shown.slice(0, overlap)) return null
    if (saved.length >= length) return message.id
  }
  return null
}
