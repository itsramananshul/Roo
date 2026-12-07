/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { zValidator } from '@hono/zod-validator'
import type { UIMessage } from 'ai'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  type ConversationStore,
  DbConversationStore,
} from '../../lib/conversations/conversation-store'
import type { Env } from '../types'
import { ConversationIdParamSchema } from '../utils/validation'

type ConversationRouteStore = Pick<
  ConversationStore,
  'list' | 'get' | 'delete' | 'insertIfAbsent' | 'pin'
>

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

export function createConversationRoutes(
  options: { store?: ConversationRouteStore } = {},
) {
  const store = options.store ?? new DbConversationStore()

  return new Hono<Env>()
    .get('/', async (c) => c.json({ conversations: await store.list() }))
    .get(
      '/:conversationId',
      zValidator('param', ConversationIdParamSchema),
      async (c) => {
        const conversation = await store.get(
          c.req.valid('param').conversationId,
        )
        if (!conversation) return c.json({ error: 'Unknown conversation' }, 404)
        return c.json({ conversation })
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
        const deleted = await store.delete(c.req.valid('param').conversationId)
        if (!deleted) return c.json({ error: 'Unknown conversation' }, 404)
        return c.json({ success: true })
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
