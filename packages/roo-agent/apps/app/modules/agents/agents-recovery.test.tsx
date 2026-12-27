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
mock.module('@/lib/browser/capabilities', () => ({
  Feature: { AGENT_HARNESS_SUPPORT: 'agents' },
}))
mock.module('@/lib/query/invalidate-everywhere', () => ({
  invalidateEverywhere: () => {},
}))
mock.module('@/lib/server-error', () => ({
  serverError: async () => new Error('refused'),
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({ baseUrl: 'http://roo.test', isLoading: false }),
}))
mock.module('@/modules/browser/capabilities.hooks', () => ({
  useCapabilities: () => ({
    supports: () => true,
    isLoading: false,
  }),
}))
mock.module('@/modules/schedules/schedules.revision', () => ({
  bumpScheduleRevision: () => {},
}))

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  serverUp = false
})

const { act, createElement } = await import('react')
const { QueryClient, QueryClientProvider } = await import(
  '@tanstack/react-query'
)
const { createRoot } = await import('react-dom/client')
const { useAcpAgents } = await import('./agents.hooks')

it('asks again until the local server starts answering', async () => {
  globalThis.fetch = (async () => {
    if (!serverUp) throw new TypeError('Failed to fetch')
    return Response.json({
      agents: [{ id: 'claude-1', name: 'Claude Code', type: 'claude' }],
    })
  }) as unknown as typeof fetch
  let state: ReturnType<typeof useAcpAgents> | undefined
  const Page = () => {
    state = useAcpAgents()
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
  expect(state?.settled).toBe(false)
  expect(state?.agents).toEqual([])

  serverUp = true
  await act(async () => {
    await Bun.sleep(2_200)
  })
  expect(state?.settled).toBe(true)
  expect(state?.agents).toHaveLength(1)
  await act(async () => root.unmount())
})
