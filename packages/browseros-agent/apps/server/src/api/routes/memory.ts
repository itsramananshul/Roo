/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Inspectable personal memory. Everything here is local: the settings page
 * lists, searches, edits and deletes exactly what the assistant has stored,
 * and the two switches are independent of chat settings.
 */

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { dbMemoryStore, type MemoryStore } from '../../lib/memory/memory-store'
import type { Env } from '../types'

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
})

const AddNoteSchema = z.object({
  text: z.string().trim().min(1).max(500),
  kind: z.enum(['fact', 'preference', 'project', 'instruction']).optional(),
  pinned: z.boolean().optional(),
})

const UpdateNoteSchema = z
  .object({
    text: z.string().trim().min(1).max(500).optional(),
    kind: z.enum(['fact', 'preference', 'project', 'instruction']).optional(),
    pinned: z.boolean().optional(),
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
      const { query, limit } = c.req.valid('query')
      return c.json({ notes: await store.listNotes({ query, limit }) })
    })
    .post('/notes', zValidator('json', AddNoteSchema), async (c) => {
      const body = c.req.valid('json')
      return c.json(
        await store.addNote({
          ...body,
          // Anything typed by the user outranks extraction, both in the list
          // and when a later turn decides what may be superseded.
          source: 'explicit',
        }),
        201,
      )
    })
    .patch(
      '/notes/:noteId',
      zValidator('param', NoteIdParamSchema),
      zValidator('json', UpdateNoteSchema),
      async (c) => {
        const note = await store.updateNote(
          c.req.valid('param').noteId,
          c.req.valid('json'),
        )
        if (!note) return c.json({ error: 'Unknown note' }, 404)
        return c.json(note)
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
