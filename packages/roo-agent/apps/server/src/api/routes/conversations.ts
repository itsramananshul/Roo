/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { zValidator } from '@hono/zod-validator'
import type { UIMessage } from 'ai'
import { Hono } from 'hono'
import { z } from 'zod'
import { agentErrorLog } from '../../lib/agents/acp/start-failure'
import { truncateText } from '../../lib/conversations/conversation-search'
import {
  type ConversationDetail,
  type ConversationStore,
  DbConversationStore,
} from '../../lib/conversations/conversation-store'
import { logger } from '../../lib/logger'
import { removeSandboxWorkspace } from '../../tools/sandbox/workspace'
import type { Env } from '../types'
import { ConversationIdParamSchema } from '../utils/validation'

type ConversationRouteStore = Pick<
  ConversationStore,
  | 'list'
  | 'get'
  | 'delete'
  | 'insertIfAbsent'
  | 'pin'
  | 'fork'
  | 'searchHistory'
> &
  Partial<Pick<ConversationStore, 'isNamedByBranch'>>

const MAX_SEARCH_CHARS = 200

const ImportConversationSchema = z.object({
  messages: z.array(
    z.custom<UIMessage>((value) => typeof value === 'object' && value !== null),
  ),
  lastMessagedAt: z.number().optional(),
  targetType: z.enum(['browseros', 'claude', 'codex']).optional(),
  origin: z.string().optional(),
  agentId: z.string().optional(),
})

const PinConversationSchema = z
  .object({
    providerId: z.string().trim().min(1).optional(),
    modelId: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine((value) => value.providerId || value.modelId, {
    message: 'providerId or modelId is required',
  })

/**
 * Re-finds a message the client knows by its own id (see resolveForkAnchor).
 * A long message is sent as a prefix plus its full `length`; older clients
 * send the whole text, which the cap still admits.
 */
export const ForkAnchorHintSchema = z.object({
  role: z.enum(['user', 'assistant']),
  text: z.string().max(100_000),
  occurrence: z.number().int().min(0),
  length: z.number().int().min(1).optional(),
})

/**
 * Branches a conversation. `before` is the edit-and-resend form: the branch
 * holds everything ahead of the edited message, which the client then sends
 * again with new text.
 */
const ForkConversationSchema = z
  .object({
    messageId: z.string().trim().min(1).max(200),
    mode: z.enum(['through', 'before']).optional(),
    hint: ForkAnchorHintSchema.optional(),
  })
  .strict()

/**
 * A conversation as these routes send it. Hono's RPC types re-derive every
 * response body through its recursive JSONParsed type, and doing that for
 * UIMessage's deeply generic part unions exceeds TypeScript's instantiation
 * depth (TS2589, reported without a location while the route's declaration
 * is emitted, so it appeared intermittently whenever this file changed). The
 * runtime JSON is unchanged; the type only stops at `unknown[]`, and the
 * app's client casts the messages back to UIMessage[] as it already did.
 */
type ConversationJson = Omit<ConversationDetail, 'messages'> & {
  messages: unknown[]
}

const asJson = (conversation: ConversationDetail): ConversationJson =>
  conversation

/** A branch shows the files its source made, so those stay with the branch. */
async function removeScratchFiles(
  store: ConversationRouteStore,
  conversationId: string,
): Promise<void> {
  try {
    if (await store.isNamedByBranch?.(conversationId)) return
    await removeSandboxWorkspace(conversationId)
  } catch (error) {
    logger.warn('Failed to remove the scratch files of a deleted chat', {
      conversationId,
      ...agentErrorLog(error),
    })
  }
}

export function createConversationRoutes(
  options: {
    store?: ConversationRouteStore
    /**
     * Stops the conversation's live run and drops its run record before the
     * row goes, so a deleted conversation is neither kept running nor
     * resumed after a restart (ChatService.deleteSession).
     */
    beforeDelete?: (conversationId: string) => Promise<void>
  } = {},
) {
  const store = options.store ?? new DbConversationStore()

  return new Hono<Env>()
    .get('/', async (c) => {
      // A long pasted text is searched by its beginning.
      const q = truncateText(
        (c.req.query('q') ?? '').trim(),
        MAX_SEARCH_CHARS,
      ).trim()
      if (!q) return c.json({ conversations: await store.list() })
      return c.json({ conversations: await store.searchHistory(q) })
    })
    .get(
      '/:conversationId',
      zValidator('param', ConversationIdParamSchema),
      async (c) => {
        const conversation = await store.get(
          c.req.valid('param').conversationId,
        )
        if (!conversation) return c.json({ error: 'Unknown conversation' }, 404)
        return c.json({ conversation: asJson(conversation) })
      },
    )
    .put(
      '/:conversationId',
      zValidator('param', ConversationIdParamSchema),
      zValidator('json', ImportConversationSchema),
      async (c) => {
        const { conversationId } = c.req.valid('param')
        const body = c.req.valid('json')
        // Import must never clobber a newer server row for the same id, so this
        // is insert-if-absent, not an upsert.
        const conversation = await store.insertIfAbsent({
          id: conversationId,
          messages: body.messages,
          targetType: body.targetType ?? 'browseros',
          origin: body.origin,
          agentId: body.agentId,
          lastMessagedAt: body.lastMessagedAt,
        })
        return c.json({ conversation, imported: conversation !== null })
      },
    )
    .delete(
      '/:conversationId',
      zValidator('param', ConversationIdParamSchema),
      async (c) => {
        const { conversationId } = c.req.valid('param')
        let ended = true
        try {
          await options.beforeDelete?.(conversationId)
        } catch (error) {
          ended = false
          // The row still goes: a run of a deleted conversation is never
          // resumed (ChatService.resumeInterruptedRuns).
          logger.warn('Failed to stop the run of a deleted conversation', {
            conversationId,
            ...agentErrorLog(error),
          })
        }
        const deleted = await store.delete(conversationId)
        if (!deleted) return c.json({ error: 'Unknown conversation' }, 404)
        // Only now that the chat is gone, and not under a run still at work.
        if (ended) await removeScratchFiles(store, conversationId)
        return c.json({ success: true })
      },
    )
    .post(
      '/:conversationId/fork',
      zValidator('param', ConversationIdParamSchema),
      zValidator('json', ForkConversationSchema),
      async (c) => {
        const { conversationId } = c.req.valid('param')
        const { messageId, mode, hint } = c.req.valid('json')
        const result = await store.fork({
          sourceId: conversationId,
          messageId,
          mode: mode ?? 'through',
          hint,
        })
        if (!result.ok) {
          return c.json(
            {
              error:
                result.reason === 'source_not_found'
                  ? 'Unknown conversation'
                  : 'Unknown message',
            },
            404,
          )
        }
        return c.json({ conversation: asJson(result.conversation) }, 201)
      },
    )
    .put(
      '/:conversationId/pin',
      zValidator('param', ConversationIdParamSchema),
      zValidator('json', PinConversationSchema),
      async (c) => {
        const conversation = await store.pin(
          c.req.valid('param').conversationId,
          c.req.valid('json'),
        )
        if (!conversation) {
          return c.json({ error: 'Unknown conversation' }, 404)
        }
        return c.json({ conversation })
      },
    )
    .delete(
      '/:conversationId/pin',
      zValidator('param', ConversationIdParamSchema),
      async (c) => {
        const conversation = await store.pin(
          c.req.valid('param').conversationId,
          null,
        )
        if (!conversation) {
          return c.json({ error: 'Unknown conversation' }, 404)
        }
        return c.json({ conversation })
      },
    )
}
