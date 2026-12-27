/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * One search box over the user's local history: message-level conversation
 * hits (so the panel can open the thread and scroll to the message) plus
 * memory notes from the existing FTS index. Both sources are local; nothing
 * here leaves the machine.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  type BrowsingMemoryStore,
  type BrowsingPageHit,
  dbBrowsingMemoryStore,
} from '../../lib/browsing-memory/browsing-store'
import {
  type ConversationStore,
  DbConversationStore,
} from '../../lib/conversations/conversation-store'
import { logger } from '../../lib/logger'
import {
  buildFtsQuery,
  cjkSubstrings,
  dbMemoryStore,
  type MemoryNote,
  type MemoryStore,
} from '../../lib/memory/memory-store'
import type { Env } from '../types'

const DEFAULT_LIMIT = 20

const SearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

interface SearchRouteDeps {
  conversations?: Pick<ConversationStore, 'search'>
  memory?: Pick<MemoryStore, 'listNotes'>
  pages?: Pick<BrowsingMemoryStore, 'search'>
}

export function createSearchRoutes(deps: SearchRouteDeps = {}) {
  const conversations = deps.conversations ?? new DbConversationStore()
  const memory = deps.memory ?? dbMemoryStore
  const pages = deps.pages ?? dbBrowsingMemoryStore

  return new Hono<Env>().get(
    '/',
    zValidator('query', SearchQuerySchema),
    async (c) => {
      const { q, limit = DEFAULT_LIMIT } = c.req.valid('query')
      c.header('Cache-Control', 'no-store')
      const [conversationHits, notes, pageHits] = await Promise.all([
        conversations.search(q, limit),
        searchMemory(memory, q, limit),
        searchPages(pages, q, limit),
      ])
      return c.json({
        query: q,
        conversations: conversationHits,
        // Null means the memory index could not be read, which the panel
        // shows as unavailable rather than as "no matching notes".
        memory: notes,
        // "Pages I've seen" from browsing memory; null when unreadable.
        pages: pageHits,
      })
    },
  )
}

async function searchMemory(
  store: Pick<MemoryStore, 'listNotes'>,
  query: string,
  limit: number,
): Promise<MemoryNote[] | null> {
  try {
    return await store.listNotes({ query, limit })
  } catch (error) {
    logger.warn('Memory search failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

async function searchPages(
  store: Pick<BrowsingMemoryStore, 'search'>,
  query: string,
  limit: number,
): Promise<BrowsingPageHit[] | null> {
  // Without indexable words or unspaced-script pieces the store lists recent
  // pages, which suits the recall tool but would read as matches in a search box.
  if (
    !buildFtsQuery(query, { searchBox: true }) &&
    cjkSubstrings(query).length === 0
  ) {
    return []
  }
  try {
    return await store.search({
      query,
      limit: Math.min(limit, 20),
      prefix: true,
    })
  } catch (error) {
    logger.warn('Browsing memory search failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
