import { afterEach, expect, it, mock } from 'bun:test'
import { parseHTML } from 'linkedom'

const { window, document } = parseHTML(
  '<!doctype html><html><body></body></html>',
)
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  HTMLIFrameElement: window.HTMLIFrameElement ?? class {},
  IS_REACT_ACT_ENVIRONMENT: true,
})

let serverUp = false
const provider = {
  id: 'openai-1',
  type: 'openai' as const,
  name: 'OpenAI',
  modelId: 'gpt-5',
  supportsImages: true,
  contextWindow: 200000,
  temperature: 0.2,
  createdAt: 1,
  updatedAt: 1,
}
mock.module('./llm-providers.api', () => ({
  listProviders: async () => {
    if (!serverUp) throw new TypeError('Failed to fetch')
    return [provider]
  },
  fetchDefaultProviderId: async () => {
    if (!serverUp) throw new TypeError('Failed to fetch')
    return provider.id
  },
  putProvider: async () => undefined,
  deleteProvider: async () => undefined,
  putDefaultProvider: async () => undefined,
}))
mock.module('./llm-providers.revision', () => ({
  watchProviderRevision: () => () => {},
}))

const { act, createElement } = await import('react')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { createRoot } = await import('react-dom/client')
const { useLlmProviders } = await import('./llm-providers.hooks')

afterEach(() => {
  serverUp = false
})

it('asks again until the local server starts answering', async () => {
  let state: ReturnType<typeof useLlmProviders> | undefined
  const Page = () => {
    state = useLlmProviders()
    return null
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const root = createRoot(document.createElement('div'))
  await act(async () =>
    root.render(
      createElement(QueryClientProvider, { client }, createElement(Page)),
    ),
  )
  await act(async () => {
    await Bun.sleep(50)
  })
  expect(state?.isUnavailable).toBe(true)
  expect(state?.providers).toEqual([])

  serverUp = true
  await act(async () => {
    await Bun.sleep(2_200)
  })
  expect(state?.isUnavailable).toBe(false)
  expect(state?.providers).toEqual([provider])
  await act(async () => root.unmount())
})
