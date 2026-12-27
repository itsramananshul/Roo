import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const idle = { mutate: () => {}, isPending: false, error: null }

mock.module('./SecretsCard', () => ({ SecretsCard: () => null }))
mock.module('@/modules/memory/memory.hooks', () => ({
  useMemory: () => ({
    settings: { notesEnabled: true, historyEnabled: true },
    notes: [],
    summaries: [],
    isLoading: false,
    error: null,
    updateSettings: idle,
    addNote: idle,
    updateNote: idle,
    deleteNote: idle,
  }),
}))
mock.module('@/modules/browsing-memory/browsing-memory.hooks', () => ({
  useBrowsingMemorySettings: () => ({
    data: {
      enabled: true,
      retentionDays: 90,
      excludedDomains: ['gov'],
      pausedHosts: [],
      pageCount: 0,
      defaultExcludedDomains: ['gov'],
    },
    error: null,
  }),
  useBrowsingMemoryMutations: () => ({
    update: idle,
    pause: idle,
    deleteAll: idle,
  }),
  useForgetSiteRecipes: () => idle,
  useSiteRecipeCount: () => ({ data: 0, error: null }),
}))

const { MemoryPage } = await import('./MemoryPage')

it('names the memory switches and lists for screen readers', () => {
  const page = renderToStaticMarkup(createElement(MemoryPage))
  expect(page).toContain('aria-label="Learn notes from chats"')
  expect(page).toContain('aria-label="Recall past conversations"')
  expect(page).toContain('aria-label="Kind of new note"')
  expect(page).toContain('aria-label="Keep pages for"')
})
