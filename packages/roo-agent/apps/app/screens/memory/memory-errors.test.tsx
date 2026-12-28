import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const mutation = (message?: string) => ({
  mutate: () => {},
  isPending: false,
  error: message ? new Error(message) : null,
})

let damagedFiles: string[] | undefined
let keyProblem: { reason: 'missing'; message: string } | undefined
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
  useTotpSettings: () => ({
    data: { enabled: true, entries: [], damagedFiles, keyProblem },
  }),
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

it('says where a damaged file with two-factor keys is kept', () => {
  const render = () => renderToStaticMarkup(createElement(MemoryPage))
  expect(render()).not.toContain('damaged')
  damagedFiles = ['C:\\Roo\\vault\\totp.json.corrupt-1']
  const page = render()
  damagedFiles = undefined
  expect(page).toContain('The file with your two-factor keys was damaged')
  expect(page).toContain('C:\\Roo\\vault\\totp.json.corrupt-1')
  expect(page).toContain('add your keys again')
})

it('names a missing encryption key without calling the files damaged', () => {
  const message = 'The key (C:\\Roo\\vault\\vault.key) is missing.'
  keyProblem = { reason: 'missing', message }
  const page = renderToStaticMarkup(createElement(MemoryPage))
  keyProblem = undefined
  expect(page).toContain(message)
  expect(page).not.toContain('damaged')
  expect(page).not.toContain('delete it')
  // They are saved, only not usable now.
  expect(page).not.toContain('0 site keys saved')
  expect(page).not.toContain('None saved.')
})
