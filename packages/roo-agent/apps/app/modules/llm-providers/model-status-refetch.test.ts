import { beforeEach, expect, it, mock } from 'bun:test'
import { removeDialog, showDialog } from '@/lib/testing/dialog-dom'

mock.module('./llm-providers.api', () => ({
  deleteProvider: async () => {},
  fetchDefaultProviderId: async () => 'p1',
  listProviders: async () => [],
  putDefaultProvider: async () => {},
  putProvider: async () => {},
}))
let changedElsewhere = () => {}
mock.module('./llm-providers.revision', () => ({
  watchProviderRevision: (onChange: () => void) => {
    changedElsewhere = onChange
    return () => {}
  },
}))

const { act, createElement } = await import('react')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { PROVIDER_MODEL_STATUS_QUERY_KEY } = await import(
  '@/modules/agents/scan-refresh.helpers'
)
const { useLlmProviders } = await import('./llm-providers.hooks')

const statusKey = [PROVIDER_MODEL_STATUS_QUERY_KEY, 'http://127.0.0.1:1']
let client: InstanceType<typeof QueryClient>
let providers: ReturnType<typeof useLlmProviders>

const Page = () => {
  providers = useLlmProviders()
  return null
}
const isStale = () => client.getQueryState(statusKey)?.isInvalidated

beforeEach(async () => {
  client = new QueryClient()
  client.setQueryData(statusKey, [])
  await showDialog(
    createElement(QueryClientProvider, { client }, createElement(Page)),
  )
  expect(isStale()).toBe(false)
})

// The chat chooser marks a model that left its provider's list, and kept the
// mark after the user had chosen another one.
it('asks again which models are listed after a provider is saved', async () => {
  const provider = {
    id: 'p1',
    type: 'openai-compatible' as const,
    name: 'Local',
    modelId: 'm-new',
    supportsImages: false,
    contextWindow: 8000,
    temperature: 0,
    createdAt: 1,
    updatedAt: 1,
  }
  await act(() => providers.saveProvider(provider))
  expect(isStale()).toBe(true)
  await removeDialog()
})

it('asks again when another Roo page saved a provider', async () => {
  await act(async () => changedElsewhere())
  expect(isStale()).toBe(true)
  await removeDialog()
})
