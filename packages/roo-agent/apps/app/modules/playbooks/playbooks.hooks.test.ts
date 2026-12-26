import { afterAll, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const toasts: Array<{ title: string; description?: string }> = []
mock.module('sonner', () => ({
  toast: {
    error: (title: string, options?: { description?: string }) =>
      toasts.push({ title, description: options?.description }),
  },
}))
mock.module('@/modules/browser/agent-server-url.hooks', () => ({
  useAgentServerUrl: () => ({
    baseUrl: 'http://127.0.0.1:1',
    isLoading: false,
    error: null,
  }),
}))

let refuse = true
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (
  input: RequestInfo | URL,
) =>
  refuse
    ? Response.json(
        { error: `${String(input).split('/').pop()} is locked` },
        { status: 500 },
      )
    : Response.json({ success: true })) as unknown as typeof fetch)
afterAll(() => fetchSpy.mockRestore())

const { usePlaybooks } = await import('./playbooks.hooks')

/** The hook's delete, as it stays running after its page was left. */
function readDelete() {
  let value: ReturnType<typeof usePlaybooks>['deletePlaybook'] | undefined
  const Probe = () => {
    value = usePlaybooks().deletePlaybook
    return null
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Probe),
    ),
  )
  return value as NonNullable<typeof value>
}

beforeEach(() => {
  toasts.length = 0
  refuse = true
})

it('names the reason for every playbook that could not be deleted', async () => {
  const remove = readDelete()
  await Promise.allSettled([
    remove.mutateAsync('first'),
    remove.mutateAsync('second'),
  ])
  expect(toasts).toEqual([
    {
      title: 'Could not delete the playbook',
      description: 'first is locked',
    },
    {
      title: 'Could not delete the playbook',
      description: 'second is locked',
    },
  ])
})

it('says nothing when the playbook was deleted', async () => {
  refuse = false
  await readDelete().mutateAsync('first')
  expect(toasts).toEqual([])
})
