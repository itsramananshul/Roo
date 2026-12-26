import { afterEach, expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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

mock.module('@/lib/browser/capabilities', () => ({ Feature: {} }))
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
  useCapabilities: () => ({}),
}))
mock.module('@/modules/schedules/schedules.revision', () => ({
  bumpScheduleRevision: () => {},
}))

const { createRoot } = await import('react-dom/client')
const { useWorkingAgentIds } = await import('./agents.hooks')

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

it('never shows the answer of an earlier opening', async () => {
  let answer: (response: Response) => void = () => {}
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      answer = resolve
    })) as unknown as typeof fetch
  let shown: string[] = []
  /** Every drawing counts, not only the last one. */
  let drawn: string[][] = []
  const Question = ({ open }: { open: boolean }) => {
    shown = useWorkingAgentIds(open)
    drawn.push(shown)
    return null
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const root = createRoot(document.createElement('div'))
  const draw = (open: boolean) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <Question open={open} />
        </QueryClientProvider>,
      ),
    )
  const reply = (response: Response) =>
    act(async () => {
      answer(response)
      await Bun.sleep(5)
    })

  await draw(true)
  expect(shown).toEqual([])
  await reply(Response.json({ agentIds: ['a1'] }))
  expect(shown).toEqual(['a1'])

  await draw(false)
  drawn = []
  await draw(true)
  expect(drawn.length).toBeGreaterThan(0)
  expect(drawn.flat()).toEqual([])
  await reply(new Response('', { status: 500 }))
  expect(shown).toEqual([])
  await act(async () => root.unmount())
})
