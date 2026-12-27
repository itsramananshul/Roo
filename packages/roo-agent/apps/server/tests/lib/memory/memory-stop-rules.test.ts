import { describe, expect, test } from 'bun:test'
import {
  isStopOnFailureRule,
  type MemoryExtraction,
  MemoryService,
} from '../../../src/lib/memory/memory-service'
import type {
  MemoryNote,
  MemoryRetrieval,
  MemorySettings,
  MemoryStore,
} from '../../../src/lib/memory/memory-store'

// The note that made Full access stop at every failed click, as it was learned.
const LEARNED_STOP_RULE =
  'When a browser action fails (e.g. dragging), stop and report the blocker to the user, then wait for the user to tell them to continue rather than retrying on their own.'

// Other ways such a rule gets worded, with and without "when" or "the user".
const STOP_RULES = [
  'After a click fails, stop and report the problem to the user.',
  'Stop and ask the user on any failed step instead of trying another way.',
  'If an action fails, report it and ask before continuing.',
  'When a click fails, stop and ask the user',
  'After a failed click, stop and report it.',
  'Stop on failed clicks.',
  'When a step fails, ask what to do.',
  'If a tool fails, ask for help.',
  'Report back if a click fails.',
  'If blocked, report to the user.',
  'If a click fails, stop and ask the user.',
  'Never continue after a failed action; ask the user first.',
  'Stop immediately after a failed browser action and report it to the user.',
]

function note(overrides: Partial<MemoryNote> = {}): MemoryNote {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    text: 'existing note',
    kind: 'fact',
    source: 'auto',
    conversationId: null,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    useCount: 0,
    pinned: false,
    scope: null,
    ...overrides,
  }
}

function createStore(retrieval: MemoryRetrieval) {
  const state = { added: [] as string[], deleted: [] as string[] }
  const settings: MemorySettings = { notesEnabled: true, historyEnabled: true }
  const store = {
    getSettings: async () => settings,
    retrieve: async () => retrieval,
    markNotesUsed: async () => undefined,
    addNote: async (input: { text: string }) => {
      state.added.push(input.text)
      return note({ text: input.text })
    },
    deleteNote: async (id: string) => {
      state.deleted.push(id)
      return true
    },
    getNote: async (id: string) =>
      retrieval.notes.find((note) => note.id === id) ?? null,
    getSummary: async () => null,
    upsertSummary: async () => undefined,
  } as unknown as MemoryStore
  return { store, state }
}

const turn = (candidates: MemoryRetrieval, userMessage: string) => ({
  conversationId: 'conversation-1',
  userMessage,
  assistantMessage: 'OK.',
  candidates,
})

describe('stop-on-failure rules in memory', () => {
  test('recognises rules about stopping or asking when something fails', () => {
    expect(
      isStopOnFailureRule({ kind: 'instruction', text: LEARNED_STOP_RULE }),
    ).toBe(true)
    expect(
      isStopOnFailureRule({
        kind: 'instruction',
        text: "If you can't drag something, stop and tell me",
      }),
    ).toBe(true)
    expect(
      isStopOnFailureRule({
        kind: 'preference',
        text: 'Prefers short answers',
      }),
    ).toBe(false)
    expect(
      isStopOnFailureRule({
        kind: 'instruction',
        text: 'Ask before sending emails',
      }),
    ).toBe(false)
    // Facts about the user's life are not behaviour rules.
    expect(
      isStopOnFailureRule({
        kind: 'fact',
        text: "Can't attend Friday meetings; tell Maya instead",
      }),
    ).toBe(false)
  })

  test('learn never stores one, even when the extractor returns it', async () => {
    const candidates = { notes: [], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () =>
        ({
          notes: [
            { text: LEARNED_STOP_RULE, kind: 'instruction' },
            { text: 'Prefers short answers', kind: 'preference' },
          ],
        }) satisfies MemoryExtraction,
    })

    await service.learn(
      turn(
        candidates,
        'if u r not able to drag or do something stop and tell me then i will tell you to continue',
      ),
    )

    expect(state.added).toEqual(['Prefers short answers'])
  })

  test.each(STOP_RULES)('is neither learned nor shown: %s', async (text) => {
    for (const kind of ['instruction', 'preference', 'site_rule'] as const) {
      const learned = note({ id: 'learned', kind, text })
      const other = note({ id: 'other', text: 'Studies chemistry' })
      const candidates = { notes: [learned, other], summaries: [] }
      const { store, state } = createStore(candidates)
      const service = new MemoryService({
        store,
        extract: async () =>
          ({
            notes: [{ text, kind, scope: 'example.com' }],
          }) satisfies MemoryExtraction,
      })

      const shown = await service.retrieve('click the button', 'conversation-1')
      expect(shown.notes.map((n) => n.id)).toEqual(['other'])

      await service.learn(
        turn({ notes: [], summaries: [] }, 'why did you stop?'),
      )
      expect(state.added).toEqual([])
    }
  })

  test('a learned one already stored is not shown to the agent; a note the user wrote is', async () => {
    const learned = note({
      id: 'learned',
      kind: 'instruction',
      text: LEARNED_STOP_RULE,
    })
    const typed = note({
      id: 'typed',
      kind: 'instruction',
      source: 'explicit',
      text: 'If a payment fails, stop and tell me',
    })
    const other = note({ id: 'other', text: 'Studies chemistry' })
    const { store } = createStore({
      notes: [learned, typed, other],
      summaries: [],
    })

    const retrieval = await new MemoryService({ store }).retrieve(
      'finish the lab reports',
      'conversation-1',
    )

    expect(retrieval.notes.map((n) => n.id)).toEqual(['typed', 'other'])
  })

  test('a note the user revokes is retired with nothing in its place', async () => {
    const stale = note({
      id: 'stale',
      kind: 'preference',
      text: 'Wants a check-in after every section',
    })
    const candidates = { notes: [stale], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () =>
        ({
          notes: [],
          retire: ['stale', 'never-shown'],
        }) satisfies MemoryExtraction,
    })

    await service.learn(
      turn(candidates, 'keep working, dont stop until you finish it'),
    )

    expect(state.deleted).toEqual(['stale'])
    expect(state.added).toEqual([])
  })
})
