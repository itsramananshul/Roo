/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Playbooks the settings page lists and edits, and the "Save as playbook"
 * action on a chat message (POST /from-conversation), which records the
 * stored conversation into Markdown steps.
 *
 * Every write passes the credential guard: playbooks are replayed into future
 * prompts, so a secret saved here would be repeated to every later run.
 */

import { zValidator } from '@hono/zod-validator'
import { PLAYBOOK_LIMITS } from '@roo/shared/constants/limits'
import { Hono } from 'hono'
import { z } from 'zod'
import { describeSecret, detectSecret } from '../../lib/memory/credential-guard'
import {
  type BuildPlaybookDeps,
  buildPlaybookFromConversation,
} from '../../lib/playbooks/playbook-recorder'
import {
  dbPlaybookStore,
  PLAYBOOK_KINDS,
  PlaybookConflictError,
  PlaybookDomainError,
  type PlaybookStore,
} from '../../lib/playbooks/playbook-store'
import type { Env } from '../types'
import { ForkAnchorHintSchema } from './conversations'

const KindSchema = z.enum(PLAYBOOK_KINDS)
const NameSchema = z.string().trim().min(1).max(120)
const StepsSchema = z
  .string()
  .trim()
  .min(1)
  .max(PLAYBOOK_LIMITS.STEPS_MAX_CHARS)
const DescriptionSchema = z.string().trim().max(500)
const DomainSchema = z.string().trim().max(253).nullable()

const ListQuerySchema = z.object({
  kind: KindSchema.optional(),
  domain: z.string().trim().max(253).optional(),
})

const CreateSchema = z.object({
  name: NameSchema,
  kind: KindSchema.optional(),
  domain: DomainSchema.optional(),
  description: DescriptionSchema.optional(),
  steps: StepsSchema,
})

const UpdateSchema = z
  .object({
    name: NameSchema.optional(),
    kind: KindSchema.optional(),
    domain: DomainSchema.optional(),
    description: DescriptionSchema.optional(),
    steps: StepsSchema.optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined), {
    message: 'At least one field is required',
  })

const FromConversationSchema = z.object({
  conversationId: z.string().trim().min(1).max(200),
  messageId: z.string().trim().min(1).max(200).optional(),
  /** Re-finds a message known by a client id, exactly as the fork route does. */
  hint: ForkAnchorHintSchema.optional(),
  name: NameSchema.optional(),
})

const IdParamSchema = z.object({ playbookId: z.string().uuid() })

function secretError(...texts: Array<string | null | undefined>) {
  const kind = detectSecret(texts.filter(Boolean).join('\n'))
  return kind
    ? {
        error: `This looks like it contains ${describeSecret(kind)}. Playbooks never store secrets; replace it with a placeholder such as [ask the user].`,
      }
    : null
}

/** Maps the store's domain errors to HTTP; anything else is a 500. */
function storeError(error: unknown) {
  if (error instanceof PlaybookConflictError) {
    return { body: { error: error.message }, status: 409 as const }
  }
  if (error instanceof PlaybookDomainError) {
    return { body: { error: error.message }, status: 400 as const }
  }
  return null
}

export function createPlaybookRoutes(
  options: { store?: PlaybookStore; recorder?: BuildPlaybookDeps } = {},
) {
  const store = options.store ?? dbPlaybookStore

  return new Hono<Env>()
    .get('/', zValidator('query', ListQuerySchema), async (c) => {
      const { kind, domain } = c.req.valid('query')
      return c.json({ playbooks: await store.list({ kind, domain }) })
    })
    .post('/', zValidator('json', CreateSchema), async (c) => {
      const body = c.req.valid('json')
      const refused = secretError(body.name, body.description, body.steps)
      if (refused) return c.json(refused, 422)
      try {
        return c.json(await store.create(body), 201)
      } catch (error) {
        const mapped = storeError(error)
        if (mapped) return c.json(mapped.body, mapped.status)
        throw error
      }
    })
    .post(
      '/from-conversation',
      zValidator('json', FromConversationSchema),
      async (c) => {
        const { conversationId, messageId, hint, name } = c.req.valid('json')
        const result = await buildPlaybookFromConversation(
          conversationId,
          { messageId, hint },
          options.recorder,
        )
        if (!result.ok) {
          return c.json(
            {
              error:
                result.reason === 'conversation_not_found'
                  ? 'This conversation is not saved, so it cannot be recorded. Private chats are never stored.'
                  : 'That message is not saved yet, so the playbook cannot stop there. Try again once the current turn finishes.',
            },
            404,
          )
        }
        const recorded = result.playbook
        // The recorder already redacts; this catches anything it missed.
        const refused = secretError(name, recorded.steps)
        if (refused) return c.json(refused, 422)
        try {
          const playbook = await store.create({
            name: await store.uniqueName(name ?? recorded.name, 'skill'),
            kind: 'skill',
            description: recorded.description,
            steps: recorded.steps,
            sourceConversationId: conversationId,
          })
          return c.json(playbook, 201)
        } catch (error) {
          const mapped = storeError(error)
          if (mapped) return c.json(mapped.body, mapped.status)
          throw error
        }
      },
    )
    .get('/:playbookId', zValidator('param', IdParamSchema), async (c) => {
      const playbook = await store.get(c.req.valid('param').playbookId)
      if (!playbook) return c.json({ error: 'Unknown playbook' }, 404)
      return c.json(playbook)
    })
    .patch(
      '/:playbookId',
      zValidator('param', IdParamSchema),
      zValidator('json', UpdateSchema),
      async (c) => {
        const patch = c.req.valid('json')
        const refused = secretError(patch.name, patch.description, patch.steps)
        if (refused) return c.json(refused, 422)
        try {
          const playbook = await store.update(
            c.req.valid('param').playbookId,
            patch,
          )
          if (!playbook) return c.json({ error: 'Unknown playbook' }, 404)
          return c.json(playbook)
        } catch (error) {
          const mapped = storeError(error)
          if (mapped) return c.json(mapped.body, mapped.status)
          throw error
        }
      },
    )
    .delete('/:playbookId', zValidator('param', IdParamSchema), async (c) => {
      const deleted = await store.delete(c.req.valid('param').playbookId)
      if (!deleted) return c.json({ error: 'Unknown playbook' }, 404)
      return c.json({ deleted: true })
    })
}
