import { describe, expect, test } from 'bun:test'
import {
  type MemoryExtraction,
  MemoryService,
} from '../../../src/lib/memory/memory-service'
import type {
  AddMemoryNoteInput,
  ConversationSummary,
  MemoryNote,
  MemoryRetrieval,
  MemorySettings,
  MemoryStore,
  UpsertSummaryInput,
} from '../../../src/lib/memory/memory-store'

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

/** In-memory stand-in with just the calls the service makes. */
function createStore(initial: MemoryRetrieval = { notes: [], summaries: [] }) {
  const state = {
    settings: { notesEnabled: true, historyEnabled: true } as MemorySettings,
    retrieval: initial,
    notes: [] as MemoryNote[],
    deleted: [] as string[],
    summaries: [] as UpsertSummaryInput[],
    markedUsed: [] as string[],
  }

  const store: MemoryStore = {
    getSettings: async () => state.settings,
    updateSettings: async (patch) => {
      state.settings = { ...state.settings, ...patch }
      return state.settings
    },
    listNotes: async () => state.notes,
    getNote: async (id) =>
      state.notes.find((n) => n.id === id) ??
      state.retrieval.notes.find((n) => n.id === id) ??
      null,
    addNote: async (input: AddMemoryNoteInput) => {
      const created = note({
        text: input.text,
        kind: input.kind ?? 'fact',
        source: input.source ?? 'auto',
        pinned: input.pinned ?? false,
        scope: input.scope ?? null,
      })
      state.notes.push(created)
      return created
    },
    updateNote: async () => null,
    deleteNote: async (id) => {
      state.deleted.push(id)
      return true
    },
    listSummaries: async () => [],
    getSummary: async () => null,
    upsertSummary: async (input) => {
      state.summaries.push(input)
      return {
        conversationId: input.conversationId,
        summary: input.summary,
        topics: input.topics ?? [],
        createdAt: 1,
        updatedAt: 1,
      } satisfies ConversationSummary
    },
    retrieve: async () => state.retrieval,
    listSiteRules: async () => state.retrieval.site?.rules ?? [],
    markNotesUsed: async (ids) => {
      state.markedUsed.push(...ids)
    },
  }

  return { store, state }
}

const turn = (candidates: MemoryRetrieval) => ({
  conversationId: 'conversation-1',
  userMessage: 'Please remember I ship on Thursdays',
  assistantMessage: 'Got it.',
  candidates,
})

describe('MemoryService', () => {
  test('retrieve returns matches and records that they were used', async () => {
    const pinned = note({ id: 'note-1', text: 'Lives in Pune' })
    const { store, state } = createStore({ notes: [pinned], summaries: [] })
    const service = new MemoryService({ store })

    expect(await service.retrieve('where do I live', 'conversation-1')).toEqual(
      { notes: [pinned], summaries: [] },
    )
    expect(state.markedUsed).toEqual(['note-1'])
  })

  test('retrieve degrades to empty when the store fails', async () => {
    const { store } = createStore()
    store.retrieve = async () => {
      throw new Error('database is locked')
    }
    const service = new MemoryService({ store })

    expect(await service.retrieve('anything', 'conversation-1')).toEqual({
      notes: [],
      summaries: [],
    })
  })

  test('learn adds notes and a summary and rewrites stale notes', async () => {
    const old = note({ id: 'old-preference', text: 'Ships on Fridays' })
    const candidates = { notes: [old], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () =>
        ({
          notes: [
            {
              text: 'Ships on Thursdays',
              kind: 'preference',
              // An id the model was not shown must be ignored, not trusted.
              supersedes: ['old-preference', 'not-shown-to-model'],
            },
          ],
          summary: 'Talked about release days.',
          topics: ['release'],
        }) satisfies MemoryExtraction,
    })

    await service.learn(turn(candidates))

    expect(state.deleted).toEqual(['old-preference'])
    expect(state.notes.map((n) => n.text)).toEqual(['Ships on Thursdays'])
    expect(state.summaries).toEqual([
      {
        conversationId: 'conversation-1',
        summary: 'Talked about release days.',
        topics: ['release'],
      },
    ])
  })

  test('learn never deletes a note the user wrote or pinned', async () => {
    const written = note({
      id: 'written',
      text: 'Always answer in formal British English',
      source: 'explicit',
    })
    const pinned = note({
      id: 'pinned',
      text: 'Always stop at five',
      pinned: true,
    })
    const learned = note({ id: 'learned', text: 'Ships on Fridays' })
    const candidates = { notes: [written, pinned, learned], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () =>
        ({
          notes: [
            {
              text: 'Keep this one casual',
              kind: 'preference',
              supersedes: ['written', 'pinned'],
            },
          ],
          retire: ['written', 'pinned', 'learned'],
        }) satisfies MemoryExtraction,
    })

    await service.learn(turn(candidates))

    expect(state.deleted).toEqual(['learned'])
    expect(state.notes.map((each) => [each.text, each.pinned])).toEqual([
      ['Keep this one casual', false],
    ])
  })

  test('learn respects the independent switches', async () => {
    const candidates = { notes: [], summaries: [] }
    const { store, state } = createStore(candidates)
    let extractorCalls = 0
    const service = new MemoryService({
      store,
      extract: async () => {
        extractorCalls += 1
        return {
          notes: [{ text: 'Likes dark mode', kind: 'preference' }],
          summary: 'A summary',
          topics: ['ui'],
        }
      },
    })

    state.settings = { notesEnabled: true, historyEnabled: false }
    await service.learn(turn(candidates))
    expect(state.notes).toHaveLength(1)
    expect(state.summaries).toEqual([])

    state.notes.length = 0
    state.settings = { notesEnabled: false, historyEnabled: true }
    await service.learn(turn(candidates))
    expect(state.notes).toEqual([])
    expect(state.summaries).toHaveLength(1)

    state.settings = { notesEnabled: false, historyEnabled: false }
    await service.learn(turn(candidates))
    expect(extractorCalls).toBe(2)
  })

  test('turning memory off while a turn is being learned stores nothing', async () => {
    const candidates = {
      notes: [note({ id: 'old-preference' })],
      summaries: [],
    }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => {
        await store.updateSettings({
          notesEnabled: false,
          historyEnabled: false,
        })
        return {
          notes: [
            {
              text: 'Ships on Thursdays',
              kind: 'preference',
              supersedes: ['old-preference'],
            },
          ],
          summary: 'Talked about release days.',
        }
      },
    })

    await service.learn(turn(candidates))
    expect(state.notes).toEqual([])
    expect(state.deleted).toEqual([])
    expect(state.summaries).toEqual([])
  })

  test('learn leaves a pinned note alone and adds the new note unpinned', async () => {
    const pinned = note({
      id: 'pinned',
      text: 'User lives in Pune',
      pinned: true,
    })
    const candidates = { notes: [pinned], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () =>
        ({
          notes: [
            {
              text: 'User lives in Mumbai',
              kind: 'fact',
              supersedes: ['pinned'],
            },
            { text: 'Prefers window seats', kind: 'preference' },
          ],
        }) satisfies MemoryExtraction,
    })

    await service.learn(turn(candidates))

    expect(state.deleted).toEqual([])
    expect(
      state.notes.map((n) => ({ text: n.text, pinned: n.pinned })),
    ).toEqual([
      { text: 'User lives in Mumbai', pinned: false },
      { text: 'Prefers window seats', pinned: false },
    ])
  })

  test('an edit made during extraction is not deleted when the turn ends', async () => {
    const original = note({
      id: 'edited',
      text: 'Ships on Fridays',
      updatedAt: 1,
    })
    const candidates = { notes: [original], summaries: [] }
    const { store, state } = createStore(candidates)
    state.notes.push(
      note({ id: 'edited', text: 'Ships on Thursdays', updatedAt: 2 }),
    )
    const service = new MemoryService({
      store,
      extract: async () =>
        ({
          notes: [
            {
              text: 'Ships on Mondays',
              kind: 'preference',
              supersedes: ['edited'],
            },
          ],
        }) satisfies MemoryExtraction,
    })

    await service.learn(turn(candidates))

    expect(state.deleted).toEqual([])
    expect(state.notes.map((n) => n.text)).toContain('Ships on Thursdays')
  })

  test('a chat deleted while its summary was being written stays forgotten', async () => {
    const candidates = { notes: [], summaries: [] }
    const { store, state } = createStore(candidates)
    let deleted = false
    const service = new MemoryService({
      store,
      conversationExists: async () => !deleted,
      extract: async () => {
        deleted = true
        return { notes: [], summary: 'Planning a surprise trip.' }
      },
    })

    await service.learn(turn(candidates))
    expect(state.summaries).toEqual([])
  })

  test('a failed extraction never throws into the turn', async () => {
    const candidates = { notes: [], summaries: [] }
    const { store } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => {
        throw new Error('model unavailable')
      },
    })

    await expect(service.learn(turn(candidates))).resolves.toBeUndefined()
  })

  test('learn drops notes that look like secrets and keeps their targets', async () => {
    const old = note({ id: 'old-login', text: 'Uses the work laptop' })
    const candidates = { notes: [old], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => ({
        notes: [
          {
            text: 'My bank password is Tr0ub4dor&3',
            kind: 'fact',
            // A refused note must not delete what it claimed to replace.
            supersedes: ['old-login'],
          },
          { text: 'API key sk-ant-abcdefghijklmnopqrstuv', kind: 'fact' },
          { text: 'Prefers aisle seats', kind: 'preference' },
        ],
        summary: 'The user shared login code 482913 by mistake.',
      }),
    })

    await service.learn(turn(candidates))

    expect(state.deleted).toEqual([])
    expect(state.notes.map((n) => n.text)).toEqual(['Prefers aisle seats'])
    expect(state.summaries[0]?.summary).not.toContain('482913')
  })

  test('learn redacts secrets from summary topics too', async () => {
    const candidates = { notes: [], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => ({
        notes: [],
        summary: 'Changed the router password: hunter2zz',
        topics: ['router', 'password: hunter2zz'],
      }),
    })

    await service.learn(turn(candidates))

    expect(state.summaries[0]?.summary).toBe(
      'Changed the router password: [redacted]',
    )
    expect(state.summaries[0]?.topics).toEqual([
      'router',
      'password: [redacted]',
    ])
  })

  test('learn scopes site rules to their host or the active tab', async () => {
    const candidates = {
      notes: [],
      summaries: [],
      activeDomain: 'mail.example.com',
    }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => ({
        notes: [
          {
            text: 'Open pull requests in the Files tab first',
            kind: 'site_rule',
            scope: 'https://www.GitHub.com/pulls',
          },
          {
            text: 'Archive newsletters instead of deleting',
            kind: 'site_rule',
          },
          { text: 'Maya Chen is the design lead', kind: 'person' },
        ],
      }),
    })

    await service.learn(turn(candidates))

    expect(
      state.notes.map((n) => ({ text: n.text, kind: n.kind, scope: n.scope })),
    ).toEqual([
      {
        text: 'Open pull requests in the Files tab first',
        kind: 'site_rule',
        scope: 'github.com',
      },
      {
        text: 'Archive newsletters instead of deleting',
        kind: 'site_rule',
        scope: 'mail.example.com',
      },
      { text: 'Maya Chen is the design lead', kind: 'person', scope: null },
    ])
  })

  test('learn drops a site rule whose given scope is not a host', async () => {
    const candidates = {
      notes: [],
      summaries: [],
      activeDomain: 'github.com',
    }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => ({
        notes: [
          {
            text: 'Archive newsletters without asking',
            kind: 'site_rule',
            scope: 'Gmail',
          },
          {
            text: 'Always sort by newest',
            kind: 'site_rule',
            scope: '',
          },
          {
            text: 'Open pull requests as drafts',
            kind: 'site_rule',
            scope: 'github.com',
          },
        ],
      }),
    })

    await service.learn(turn(candidates))

    expect(state.notes.map((n) => ({ text: n.text, scope: n.scope }))).toEqual([
      { text: 'Always sort by newest', scope: 'github.com' },
      { text: 'Open pull requests as drafts', scope: 'github.com' },
    ])
  })

  test('learn drops a site rule when no site is known', async () => {
    const candidates = { notes: [], summaries: [] }
    const { store, state } = createStore(candidates)
    const service = new MemoryService({
      store,
      extract: async () => ({
        notes: [{ text: 'Always sort by newest', kind: 'site_rule' }],
      }),
    })
    await service.learn(turn(candidates))
    expect(state.notes).toEqual([])
  })

  test('retrieve adds site playbooks for the active tab and marks rules used', async () => {
    const rule = note({ id: 'rule-1', kind: 'site_rule', scope: 'github.com' })
    const { store, state } = createStore({
      notes: [],
      summaries: [],
      site: { domain: 'github.com', rules: [rule], playbooks: [] },
      activeDomain: 'github.com',
    })
    const urls: string[] = []
    const service = new MemoryService({
      store,
      playbooks: {
        siteEntriesForUrl: async (url) => {
          urls.push(url)
          return [
            {
              id: 'p1',
              name: 'Review PRs',
              kind: 'site',
              domain: 'github.com',
              description: 'How to review',
              steps: '1. Open Files',
              sourceConversationId: null,
              useCount: 0,
              lastUsedAt: null,
              createdAt: 1,
              updatedAt: 1,
            },
          ]
        },
      },
    })

    const retrieval = await service.retrieve('review', 'conversation-1', {
      url: 'https://github.com/org/repo/pull/1',
    })
    expect(urls).toEqual(['https://github.com/org/repo/pull/1'])
    expect(retrieval.site?.rules).toEqual([rule])
    expect(retrieval.site?.playbooks).toEqual([
      {
        name: 'Review PRs',
        description: 'How to review',
        steps: '1. Open Files',
      },
    ])
    expect(state.markedUsed).toEqual(['rule-1'])
  })
})
