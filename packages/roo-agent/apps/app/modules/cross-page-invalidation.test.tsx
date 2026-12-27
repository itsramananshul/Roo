import { afterEach, expect, it, mock, spyOn } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const invalidated: unknown[] = []
mock.module('@/lib/query/invalidate-everywhere', () => ({
  invalidateEverywhere: async (
    _client: unknown,
    keys: unknown[],
  ): Promise<void> => {
    invalidated.push(...(keys as unknown[]))
  },
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://127.0.0.1:1',
    isLoading: false,
    error: null,
  }),
}))
mock.module('@/modules/browsing-memory/browsing-memory.api', () => ({
  getBrowsingMemorySettings: async () => ({}),
  getSiteRecipeCount: async () => 0,
  updateBrowsingMemorySettings: async (patch: unknown) => patch,
  setBrowsingMemorySitePaused: async (host: string, paused: boolean) => ({
    enabled: true,
    pausedSites: paused ? [host] : [],
  }),
  deleteAllBrowsingMemory: async () => {},
  forgetSiteRecipes: async () => {},
}))
mock.module('@/modules/browsing-memory/browsing-memory.storage', () => ({
  browsingMemoryEnabledHint: { setValue: async () => {} },
}))

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () =>
  Response.json({ success: true })) as unknown as typeof fetch)
afterEach(() => {
  fetchSpy.mockReset()
  fetchSpy.mockImplementation((async () =>
    Response.json({ success: true })) as unknown as typeof fetch)
})

const { useSavePlaybookFromConversation } = await import(
  './playbooks/playbooks.hooks'
)
const { useSaveDemonstration } = await import(
  './playbooks/demo-recording.hooks'
)
const { useBrowsingMemoryMutations } = await import(
  './browsing-memory/browsing-memory.hooks'
)

function read<T>(useHook: () => T): T {
  let value: T | undefined
  const Probe = () => {
    value = useHook()
    return null
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Probe),
    ),
  )
  return value as T
}

it('tells other open pages when a playbook is saved or a site is paused', async () => {
  await read(useSavePlaybookFromConversation).mutateAsync({
    conversationId: 'c1',
  })
  expect(invalidated).toContainEqual(['playbooks', 'http://127.0.0.1:1'])

  invalidated.length = 0
  await read(useBrowsingMemoryMutations).pause.mutateAsync({
    host: 'example.com',
    paused: true,
  })
  expect(invalidated).toContainEqual(['browsing-memory', 'settings'])

  invalidated.length = 0
  await read(useSaveDemonstration).mutateAsync({
    name: 'Saved task',
    steps: [],
  })
  expect(invalidated).toContainEqual(['playbooks', 'http://127.0.0.1:1'])
})
