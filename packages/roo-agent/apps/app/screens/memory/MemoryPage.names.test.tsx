import { expect, it, mock } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const idle = { mutate: () => {}, isPending: false, error: null }
let notes: Array<Record<string, unknown>> = []

mock.module('./SecretsCard', () => ({ SecretsCard: () => null }))
mock.module('@/modules/memory/memory.hooks', () => ({
  useMemory: () => ({
    settings: { notesEnabled: true, historyEnabled: true },
    notes,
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

it('wraps a long note and its site inside the list instead of under the buttons', () => {
  notes = [
    {
      id: 'n1',
      text: 'Use https://intranet.example-company.com/reports/quarterly/2026/q4/financial-overview?tab=summary&currency=EUR for reports',
      kind: 'fact',
      scope: null,
      source: 'explicit',
      pinned: false,
    },
    {
      id: 'n2',
      text: 'Open invoices first',
      kind: 'site_rule',
      scope: 'my-company-ai-foundry-eastus2.cognitiveservices.azure.com',
      source: 'explicit',
      pinned: true,
    },
  ]
  try {
    const page = renderToStaticMarkup(createElement(MemoryPage))
    expect(page).toContain('wrap-anywhere')
    expect(page).toContain('max-w-full')
    expect(page).toContain('whitespace-normal')
    expect(page).toContain('flex-[1_1_7rem]')
    expect(page).toContain('flex-wrap')
    expect(page).toContain(
      'my-company-ai-foundry-eastus2.<wbr/>cognitiveservices.<wbr/>azure.<wbr/>com',
    )
  } finally {
    notes = []
  }
})
