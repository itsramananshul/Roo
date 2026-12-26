import { afterEach, expect, it, mock } from 'bun:test'
import {
  handlersOf,
  pressSubmit,
  removeDialog,
  showDialog,
} from '@/lib/testing/dialog-dom'

const refusal = 'Could not read: a.example b.example'
const saved: unknown[] = []
const idle = { mutate: () => {}, isPending: false, error: null }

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
    update: {
      ...idle,
      mutate: (patch: unknown, options: { onError: (e: Error) => void }) => {
        saved.push(patch)
        options.onError(new Error(refusal))
      },
    },
    pause: idle,
    deleteAll: idle,
  }),
  useForgetSiteRecipes: () => idle,
  useSiteRecipeCount: () => ({ data: 0, error: null }),
}))

// Both need a real browser and play no part here.
mock.module('@/components/ui/switch', () => ({ Switch: () => null }))
mock.module('@/components/ui/select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}))

const { act, createElement } = await import('react')
const { BrowsingMemoryCard } = await import('./BrowsingMemoryCard')

afterEach(removeDialog)

it('says under the list why it was not saved and keeps the text', async () => {
  await showDialog(createElement(BrowsingMemoryCard))
  const list = document.querySelector('textarea[name=domains]')
  await act(async () => {
    handlersOf(list).onChange({
      target: { name: 'domains', value: 'gov\na.example b.example' },
      type: 'change',
    })
  })
  await pressSubmit()
  expect(saved).toEqual([{ excludedDomains: ['gov', 'a.example b.example'] }])
  expect(document.querySelector('form')?.textContent).toContain(refusal)
  expect(String(handlersOf(list).value)).toBe('gov\na.example b.example')
})
