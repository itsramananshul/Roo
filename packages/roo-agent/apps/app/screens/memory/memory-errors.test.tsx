import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const mutation = (message?: string) => ({
  mutate: () => {},
  isPending: false,
  error: message ? new Error(message) : null,
})

mock.module('@/modules/memory/memory.hooks', () => ({
  useMemory: () => ({
    settings: { notesEnabled: true, historyEnabled: true },
    notes: [],
    summaries: [],
    isLoading: false,
    error: null,
    updateSettings: mutation('settings refused'),
    addNote: mutation(),
    updateNote: mutation(),
    deleteNote: mutation('note refused'),
  }),
}))
mock.module('@/modules/secrets/secrets.hooks', () => ({
  useTotpSettings: () => ({ data: { enabled: true, entries: [] } }),
  useSavedSessions: () => ({ data: [] }),
  useSecretsMutations: () => ({
    setEnabled: mutation('switch refused'),
    addKey: mutation(),
    deleteKey: mutation('key refused'),
    deleteSession: mutation('session refused'),
  }),
}))
mock.module('./BrowsingMemoryCard', () => ({ BrowsingMemoryCard: () => null }))

const { MemoryPage } = await import('./MemoryPage')

// Deleting a note, a two-factor key or a saved sign-in is a privacy choice; one
// that failed used to look exactly like one that had not been clicked.
it('says which memory or secret could not be changed', () => {
  const page = renderToStaticMarkup(createElement(MemoryPage))
  for (const message of [
    'Could not change the setting: settings refused',
    'Could not delete the note: note refused',
    'Could not change the setting: switch refused',
    'Could not remove the key: key refused',
    'Could not delete the session: session refused',
  ]) {
    expect(page).toContain(message)
  }
})
