/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Inspectable personal memory. Everything here is local: the settings page
 * lists, searches, edits and deletes exactly what the assistant has stored,
 * and the two switches are independent of chat settings.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import {
  describeSecret,
  detectSecret,
  SecretContentError,
} from '../../lib/memory/credential-guard'
import {
  dbMemoryStore,
  MEMORY_NOTE_KINDS,
  type MemoryStore,
} from '../../lib/memory/memory-store'
import { normalizeDomain } from '../../lib/playbooks/site-domain'
import type { Env } from '../types'

const NoteKindSchema = z.enum(MEMORY_NOTE_KINDS)
/** A host such as "github.com"; a URL is accepted and reduced to its host. */
const ScopeSchema = z
  .string()
  .trim()
  .max(253)
  .nullable()
  .refine((value) => value === null || value === '' || normalizeDomain(value), {
    message: 'Scope must be a website host such as "github.com"',
  })

function secretError(text: string | undefined) {
  const kind = text ? detectSecret(text) : null
  return kind
    ? {
        error: `This looks like ${describeSecret(kind)}. Memory never stores secrets; remove it and try again.`,
      }
    : null
}

const MemorySettingsSchema = z
  .object({
    notesEnabled: z.boolean().optional(),
    historyEnabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.notesEnabled !== undefined || value.historyEnabled !== undefined,
    { message: 'At least one setting is required' },
  )

const ListNotesQuerySchema = z.object({
  query: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  kind: NoteKindSchema.optional(),
})

const AddNoteSchema = z
  .object({
    text: z.string().trim().min(1).max(500),
    kind: NoteKindSchema.optional(),
    pinned: z.boolean().optional(),
    scope: ScopeSchema.optional(),
  })
  // A site rule without a site would never be shown to the assistant.
  .refine((value) => value.kind !== 'site_rule' || Boolean(value.scope), {
    message: 'A site rule needs a scope such as "github.com"',
    path: ['scope'],
  })

const UpdateNoteSchema = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    kind: NoteKindSchema.optional(),
    pinned: z.boolean().optional(),
    scope: ScopeSchema.optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined), {
    message: 'At least one field is required',
  })

const NoteIdParamSchema = z.object({ noteId: z.string().uuid() })

export function createMemoryRoutes(options: { store?: MemoryStore } = {}) {
  const store = options.store ?? dbMemoryStore

  return new Hono<Env>()
    .get('/settings', async (c) => c.json(await store.getSettings()))
    .put('/settings', zValidator('json', MemorySettingsSchema), async (c) =>
      c.json(await store.updateSettings(c.req.valid('json'))),
    )
    .get('/notes', zValidator('query', ListNotesQuerySchema), async (c) => {
      const { query, limit, kind } = c.req.valid('query')
      return c.json({ notes: await store.listNotes({ query, limit, kind }) })
    })
    .post('/notes', zValidator('json', AddNoteSchema), async (c) => {
      const body = c.req.valid('json')
      const refused = secretError(body.text)
      if (refused) return c.json(refused, 422)
      try {
        return c.json(
          await store.addNote({
            ...body,
            // Anything typed by the user outranks extraction, both in the list
            // and when a later turn decides what may be superseded.
            source: 'explicit',
          }),
          201,
        )
      } catch (error) {
        // The store re-checks below every caller; keep its refusal a 422.
        if (error instanceof SecretContentError) {
          return c.json({ error: error.message }, 422)
        }
        throw error
      }
    })
    .patch(
      '/notes/:noteId',
      zValidator('param', NoteIdParamSchema),
      zValidator('json', UpdateNoteSchema),
      async (c) => {
        const patch = c.req.valid('json')
        const refused = secretError(patch.text)
        if (refused) return c.json(refused, 422)
        const noteId = c.req.valid('param').noteId
        if (patch.kind === 'site_rule' || patch.scope !== undefined) {
          const current = await store.getNote(noteId)
          if (!current) return c.json({ error: 'Unknown note' }, 404)
          const kind = patch.kind ?? current.kind
          const scope = patch.scope !== undefined ? patch.scope : current.scope
          if (kind === 'site_rule' && !scope) {
            return c.json(
              { error: 'A site rule needs a scope such as "github.com"' },
              400,
            )
          }
        }
        try {
          const note = await store.updateNote(noteId, patch)
          if (!note) return c.json({ error: 'Unknown note' }, 404)
          return c.json(note)
        } catch (error) {
          if (error instanceof SecretContentError) {
            return c.json({ error: error.message }, 422)
          }
          throw error
        }
      },
    )
    .delete(
      '/notes/:noteId',
      zValidator('param', NoteIdParamSchema),
      async (c) => {
        const deleted = await store.deleteNote(c.req.valid('param').noteId)
        if (!deleted) return c.json({ error: 'Unknown note' }, 404)
        return c.json({ deleted: true })
      },
    )
    .get('/summaries', async (c) =>
      c.json({ summaries: await store.listSummaries() }),
    )
}
