import { afterEach, expect, it, jest, mock } from 'bun:test'
import { QueryClientProvider } from '@tanstack/react-query'
import { parseHTML } from 'linkedom'
import { act } from 'react'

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
const fail = () => {
  throw new TypeError('Failed to fetch')
}

mock.module('@/modules/llm-providers/llm-providers.api', () => ({
  listProviders: async () => {
    if (!serverUp) fail()
    return []
  },
  fetchDefaultProviderId: async () => {
    if (!serverUp) fail()
    return null
  },
  putProvider: async () => {},
  deleteProvider: async () => {},
  putDefaultProvider: async () => {},
}))
mock.module('@/modules/llm-providers/llm-providers.revision', () => ({
  watchProviderRevision: () => () => {},
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://roo.test',
    isLoading: false,
    error: null,
  }),
}))
mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({ supports: () => true, isLoading: false }),
}))
mock.module('@/modules/schedules/schedules.revision', () => ({
  bumpScheduleRevision: () => {},
}))
mock.module('@/lib/browser/capabilities', () => ({
  Feature: { AGENT_HARNESS_SUPPORT: 'AGENT_HARNESS_SUPPORT' },
}))

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  jest.useRealTimers()
})

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

/** Lets `ms` pass, with the promises before and after it settled. */
const pass = async (ms: number) => {
  const step = 250
  for (let done = 0; done < ms; done += step) {
    await act(async () => {
      await flush()
      jest.advanceTimersByTime(Math.min(step, ms - done))
      await flush()
    })
  }
}

it('becomes ready on the home page when the server starts late', async () => {
  jest.useFakeTimers()
  globalThis.fetch = (async () => {
    if (!serverUp) fail()
    return Response.json({ agents: [] })
  }) as unknown as typeof fetch
  const { createRoot } = await import('react-dom/client')
  const { createQueryClient } = await import('@/lib/query/query-client')
  const { useChatTargetSelection } = await import('./use-chat-target-selection')
  const client = createQueryClient()
  let state: ReturnType<typeof useChatTargetSelection> | undefined
  const Probe = () => {
    state = useChatTargetSelection()
    return null
  }
  const root = createRoot(document.createElement('div'))

  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  )
  await pass(20_000)
  expect(state?.isSettled).toBe(false)

  serverUp = true
  await pass(60_000)
  expect(state?.isSettled).toBe(true)
  expect(state?.isLoadingProviders).toBe(false)

  await act(async () => root.unmount())
  client.clear()
})
