import { describe, expect, it } from 'bun:test'
import { createMemoryRoutes } from '../../../src/api/routes/memory'
import type {
  AddMemoryNoteInput,
  MemoryNote,
  MemorySettings,
  MemoryStore,
  UpdateMemoryNoteInput,
} from '../../../src/lib/memory/memory-store'

const NOTE_ID = '00000000-0000-4000-8000-000000000001'

function note(overrides: Partial<MemoryNote> = {}): MemoryNote {
  return {
    id: NOTE_ID,
    text: 'Prefers short answers',
    kind: 'preference',
    source: 'explicit',
    conversationId: null,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    useCount: 0,
    pinned: false,
    ...overrides,
  }
}

function createStore() {
  const state = {
    settings: { notesEnabled: true, historyEnabled: true } as MemorySettings,
    notes: [note()],
    lastQuery: undefined as string | undefined,
  }

  const store: MemoryStore = {
    getSettings: async () => state.settings,
    updateSettings: async (patch) => {
      state.settings = { ...state.settings, ...patch }
      return state.settings
    },
    listNotes: async (options) => {
      state.lastQuery = options?.query
      return state.notes
    },
    getNote: async (id) => state.notes.find((n) => n.id === id) ?? null,
    addNote: async (input: AddMemoryNoteInput) => {
      const created = note({
        id: crypto.randomUUID(),
        text: input.text,
        source: input.source ?? 'auto',
        pinned: input.pinned ?? false,
      })
      state.notes.push(created)
      return created
    },
    updateNote: async (id, patch: UpdateMemoryNoteInput) => {
      const existing = state.notes.find((n) => n.id === id)
      if (!existing) return null
      return Object.assign(existing, patch)
    },
    deleteNote: async (id) => {
      const before = state.notes.length
      state.notes = state.notes.filter((n) => n.id !== id)
      return state.notes.length !== before
    },
    listSummaries: async () => [],
    getSummary: async () => null,
    upsertSummary: async (input) => ({
      conversationId: input.conversationId,
      summary: input.summary,
      topics: input.topics ?? [],
      createdAt: 1,
      updatedAt: 1,
    }),
    retrieve: async () => ({ notes: [], summaries: [] }),
    markNotesUsed: async () => undefined,
  }

  return { store, state }
}

describe('memory routes', () => {
  it('reads and updates the independent settings', async () => {
    const { store } = createStore()
    const routes = createMemoryRoutes({ store })

    expect(await (await routes.request('/settings')).json()).toEqual({
      notesEnabled: true,
      historyEnabled: true,
    })

    const response = await routes.request('/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ historyEnabled: false }),
    })
    expect(await response.json()).toEqual({
      notesEnabled: true,
      historyEnabled: false,
    })
  })

  it('passes a search through to the store', async () => {
    const { store, state } = createStore()
    const routes = createMemoryRoutes({ store })

    await routes.request('/notes?query=short+answers')
    expect(state.lastQuery).toBe('short answers')
  })

  it('stores a typed note as explicit', async () => {
    const { store } = createStore()
    const routes = createMemoryRoutes({ store })

    const response = await routes.request('/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Call me Anshul', kind: 'fact' }),
    })

    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      text: 'Call me Anshul',
      source: 'explicit',
    })
  })

  it('accepts a site rule for a host name with non-English letters', async () => {
    const { store } = createStore()
    const routes = createMemoryRoutes({ store })

    const response = await routes.request('/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Open the branch overview first',
        kind: 'site_rule',
        scope: 'münchen.de',
      }),
    })

    expect(response.status).toBe(201)
  })

  it('rejects an empty note and an unknown id', async () => {
    const { store } = createStore()
    const routes = createMemoryRoutes({ store })

    const empty = await routes.request('/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    })
    expect(empty.status).toBe(400)

    const unknown = await routes.request(
      '/notes/00000000-0000-4000-8000-0000000000ff',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      },
    )
    expect(unknown.status).toBe(404)
  })

  it('deletes a note and reports a missing one', async () => {
    const { store } = createStore()
    const routes = createMemoryRoutes({ store })

    const deleted = await routes.request(`/notes/${NOTE_ID}`, {
      method: 'DELETE',
    })
    expect(await deleted.json()).toEqual({ deleted: true })

    const missing = await routes.request(`/notes/${NOTE_ID}`, {
      method: 'DELETE',
    })
    expect(missing.status).toBe(404)
  })
})
